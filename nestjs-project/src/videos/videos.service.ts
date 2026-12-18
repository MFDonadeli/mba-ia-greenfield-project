import { randomUUID } from 'node:crypto';
import { InjectQueue } from '@nestjs/bullmq';
import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import type { Queue } from 'bullmq';
import { QueryFailedError, Repository } from 'typeorm';
import { Channel } from '../channels/entities/channel.entity';
import storageConfig from '../config/storage.config';
import {
  PROCESS_VIDEO_JOB,
  VIDEO_PROCESSING_QUEUE,
} from '../queue/queue.constants';
import { StorageService } from '../storage/storage.service';
import { buildContentDisposition } from './content-disposition.util';
import { InitiateUploadDto } from './dto/initiate-upload.dto';
import type {
  SignedVideoUrlDto,
  VideoResponseDto,
} from './dto/video-response.dto';
import { Video, VideoStatus } from './entities/video.entity';
import { generatePublicId } from './public-id.util';
import { toVideoResponse } from './video-response.mapper';
import {
  MAX_PART_COUNT,
  MAX_PUBLIC_ID_ATTEMPTS,
  PROCESS_VIDEO_JOB_OPTIONS,
  PUBLIC_ID_PATTERN,
  TITLE_MAX_LENGTH,
  originalStorageKey,
  processVideoJobId,
} from './videos.constants';
import {
  InvalidPartNumberException,
  InvalidVideoStatusException,
  UnsupportedMediaTypeException,
  UploadIncompleteException,
  UploadTooLargeException,
  VideoNotFoundException,
  VideoNotReadyException,
} from './videos.exceptions';
import type {
  CompleteUploadResult,
  InitiateUploadResult,
  PartUrlsResult,
  ProcessVideoJobData,
  UploadedPartsResult,
} from './videos.types';

const PG_UNIQUE_VIOLATION = '23505';
const PUBLIC_ID_CONSTRAINT_COLUMN = 'public_id';

function isPublicIdCollision(err: unknown): boolean {
  if (!(err instanceof QueryFailedError)) return false;
  const { code, detail } = err as QueryFailedError & {
    code?: unknown;
    detail?: unknown;
  };
  return (
    code === PG_UNIQUE_VIOLATION &&
    typeof detail === 'string' &&
    detail.includes(PUBLIC_ID_CONSTRAINT_COLUMN)
  );
}

/** Filename without its last extension, truncated to the title column. */
function titleFromFilename(filename: string): string {
  const dot = filename.lastIndexOf('.');
  const base = dot > 0 ? filename.slice(0, dot) : filename;
  return base.slice(0, TITLE_MAX_LENGTH);
}

@Injectable()
export class VideosService {
  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    @InjectRepository(Channel)
    private readonly channelRepository: Repository<Channel>,
    private readonly storage: StorageService,
    @InjectQueue(VIDEO_PROCESSING_QUEUE)
    private readonly queue: Queue<ProcessVideoJobData>,
    @Inject(storageConfig.KEY)
    private readonly config: ConfigType<typeof storageConfig>,
  ) {}

  async initiateUpload(
    userId: string,
    dto: InitiateUploadDto,
  ): Promise<InitiateUploadResult> {
    if (!dto.mime_type.startsWith('video/')) {
      throw new UnsupportedMediaTypeException();
    }
    if (dto.size_bytes > this.config.uploadMaxBytes) {
      throw new UploadTooLargeException();
    }
    const partSize = this.config.uploadPartSizeBytes;
    const partCount = Math.ceil(dto.size_bytes / partSize);
    if (partCount > MAX_PART_COUNT) {
      throw new UploadTooLargeException();
    }

    const channelId = await this.resolveChannelId(userId);
    const id = randomUUID();
    const storageKey = originalStorageKey(id);
    const uploadId = await this.storage.createMultipartUpload(
      storageKey,
      dto.mime_type,
    );

    let video: Video;
    try {
      video = await this.insertDraft({
        id,
        channel_id: channelId,
        title: titleFromFilename(dto.filename),
        original_filename: dto.filename,
        mime_type: dto.mime_type,
        size_bytes: String(dto.size_bytes),
        storage_key: storageKey,
        upload_id: uploadId,
        part_size_bytes: partSize,
        part_count: partCount,
      });
    } catch (err) {
      // Without a row the multipart upload would be unreachable: release it.
      await this.storage.abortMultipartUpload(storageKey, uploadId);
      throw err;
    }

    return {
      public_id: video.public_id,
      status: video.status,
      part_size_bytes: video.part_size_bytes,
      part_count: video.part_count,
      url_ttl_seconds: this.config.uploadUrlTtlSeconds,
    };
  }

  async signUploadParts(
    userId: string,
    publicId: string,
    partNumbers: number[],
  ): Promise<PartUrlsResult> {
    const video = await this.findOwnedDraft(userId, publicId);
    if (partNumbers.some((n) => n > video.part_count)) {
      throw new InvalidPartNumberException();
    }

    const ttl = this.config.uploadUrlTtlSeconds;
    const expiresAt = new Date(Date.now() + ttl * 1000).toISOString();
    const urls = await Promise.all(
      partNumbers.map(async (partNumber) => ({
        part_number: partNumber,
        url: await this.storage.presignUploadPart(
          video.storage_key,
          this.uploadIdOf(video),
          partNumber,
          ttl,
        ),
      })),
    );
    return { urls, expires_at: expiresAt };
  }

  async listUploadedParts(
    userId: string,
    publicId: string,
  ): Promise<UploadedPartsResult> {
    const video = await this.findOwnedDraft(userId, publicId);
    const parts = await this.storage.listParts(
      video.storage_key,
      this.uploadIdOf(video),
    );
    return {
      parts: parts.map((p) => ({
        part_number: p.partNumber,
        size_bytes: p.sizeBytes,
        etag: p.etag,
      })),
    };
  }

  async completeUpload(
    userId: string,
    publicId: string,
  ): Promise<CompleteUploadResult> {
    const video = await this.findOwnedDraft(userId, publicId);
    const uploadId = this.uploadIdOf(video);

    // The server's own ListParts is the source of truth, never a client list.
    const stored = await this.storage.listParts(video.storage_key, uploadId);
    const expected = new Set(
      Array.from({ length: video.part_count }, (_, i) => i + 1),
    );
    const parts = stored.filter((p) => expected.has(p.partNumber));
    const totalBytes = parts.reduce((sum, p) => sum + p.sizeBytes, 0);
    if (
      parts.length !== video.part_count ||
      totalBytes !== Number(video.size_bytes)
    ) {
      throw new UploadIncompleteException();
    }

    await this.storage.completeMultipartUpload(
      video.storage_key,
      uploadId,
      parts.map((p) => ({ partNumber: p.partNumber, etag: p.etag })),
    );

    const result = await this.videoRepository
      .createQueryBuilder()
      .update(Video)
      .set({ status: VideoStatus.PROCESSING, upload_id: null })
      .where('id = :id AND status = :status', {
        id: video.id,
        status: VideoStatus.DRAFT,
      })
      .execute();
    if (result.affected !== 1) {
      throw new InvalidVideoStatusException();
    }

    // If this enqueue fails, the abandoned-upload sweep re-enqueues
    // `processing` videos with no live job (phase-03-videos/TD-11).
    await this.queue.add(
      PROCESS_VIDEO_JOB,
      { videoId: video.id },
      {
        jobId: processVideoJobId(video.id),
        ...PROCESS_VIDEO_JOB_OPTIONS,
        backoff: { ...PROCESS_VIDEO_JOB_OPTIONS.backoff },
      },
    );

    return { public_id: video.public_id, status: VideoStatus.PROCESSING };
  }

  async abortUpload(userId: string, publicId: string): Promise<void> {
    const video = await this.findOwnedDraft(userId, publicId);
    await this.storage.abortMultipartUpload(
      video.storage_key,
      this.uploadIdOf(video),
    );
    await this.videoRepository.delete({
      id: video.id,
      status: VideoStatus.DRAFT,
    });
  }

  async getOwnedVideo(
    userId: string,
    publicId: string,
  ): Promise<VideoResponseDto> {
    const video = await this.findOwned(userId, publicId);
    const thumbnailUrl =
      video.status === VideoStatus.READY && video.thumbnail_key !== null
        ? await this.storage.presignGetObject(
            video.thumbnail_key,
            this.config.playbackUrlTtlSeconds,
            { audience: 'public' },
          )
        : null;
    return toVideoResponse(video, thumbnailUrl);
  }

  /** Progressive playback (HTTP Range / 206) straight from storage (TD-10). */
  async getPlaybackUrl(
    userId: string,
    publicId: string,
  ): Promise<SignedVideoUrlDto> {
    const video = await this.findOwnedReady(userId, publicId);
    return this.signOriginal(video);
  }

  /** Same primitive as playback, with a signed `attachment` disposition. */
  async getDownloadUrl(
    userId: string,
    publicId: string,
  ): Promise<SignedVideoUrlDto> {
    const video = await this.findOwnedReady(userId, publicId);
    return this.signOriginal(
      video,
      buildContentDisposition(video.original_filename),
    );
  }

  private async insertDraft(fields: Partial<Video>): Promise<Video> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.videoRepository.save(
          this.videoRepository.create({
            ...fields,
            public_id: generatePublicId(),
          }),
        );
      } catch (err) {
        if (!isPublicIdCollision(err) || attempt >= MAX_PUBLIC_ID_ATTEMPTS) {
          throw err;
        }
      }
    }
  }

  private async resolveChannelId(userId: string): Promise<string> {
    const channel = await this.channelRepository.findOne({
      where: { user_id: userId },
      select: { id: true },
    });
    if (!channel) {
      // Every registered user owns a channel (phase-02-auth); absence is a bug.
      throw new Error(`Channel not found for user ${userId}`);
    }
    return channel.id;
  }

  /**
   * Owner-scoped lookup: a non-owner, an unknown id and a malformed id all give
   * the same VIDEO_NOT_FOUND (phase-03-videos/TD-10).
   */
  private async findOwned(userId: string, publicId: string): Promise<Video> {
    if (!PUBLIC_ID_PATTERN.test(publicId)) {
      throw new VideoNotFoundException();
    }
    const channelId = await this.resolveChannelId(userId);
    const video = await this.videoRepository.findOne({
      where: { public_id: publicId, channel_id: channelId },
    });
    if (!video) {
      throw new VideoNotFoundException();
    }
    return video;
  }

  private async findOwnedDraft(
    userId: string,
    publicId: string,
  ): Promise<Video> {
    const video = await this.findOwned(userId, publicId);
    if (video.status !== VideoStatus.DRAFT) {
      throw new InvalidVideoStatusException();
    }
    return video;
  }

  private async findOwnedReady(
    userId: string,
    publicId: string,
  ): Promise<Video> {
    const video = await this.findOwned(userId, publicId);
    if (video.status !== VideoStatus.READY) {
      throw new VideoNotReadyException();
    }
    return video;
  }

  private async signOriginal(
    video: Video,
    contentDisposition?: string,
  ): Promise<SignedVideoUrlDto> {
    const ttl = this.config.playbackUrlTtlSeconds;
    const expiresAt = new Date(Date.now() + ttl * 1000).toISOString();
    const url = await this.storage.presignGetObject(video.storage_key, ttl, {
      audience: 'public',
      contentDisposition,
    });
    return { url, expires_at: expiresAt };
  }

  private uploadIdOf(video: Video): string {
    if (video.upload_id === null) {
      // A draft always carries its UploadId (set at initiate).
      throw new Error(`Draft video ${video.id} has no upload_id`);
    }
    return video.upload_id;
  }
}
