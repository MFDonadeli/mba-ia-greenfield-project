import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { type Job, UnrecoverableError } from 'bullmq';
import { DataSource, Repository } from 'typeorm';
import { evaluateMedia, thumbnailTimeSeconds } from '../media/media-allowlist';
import { MediaProbeService } from '../media/media-probe.service';
import { UnreadableMediaError } from '../media/media.errors';
import type { MediaMetadata } from '../media/media.types';
import {
  PROCESS_VIDEO_JOB,
  SWEEP_ABANDONED_UPLOADS_JOB,
  VIDEO_PROCESSING_QUEUE,
} from '../queue/queue.constants';
import { StorageService } from '../storage/storage.service';
import { Video, VideoStatus } from '../videos/entities/video.entity';
import { thumbnailStorageKey } from '../videos/videos.constants';
import type { ProcessVideoJobData } from '../videos/videos.types';
import {
  INTERNAL_READ_URL_TTL_SECONDS,
  PROCESSING_FAILED,
  THUMBNAIL_CONTENT_TYPE,
  UNREADABLE_MEDIA,
  type VideoFailureReason,
} from './worker.constants';
import { VideosSweepService } from './videos-sweep.service';

/** Every job of the queue: `process-video` carries a video; the sweep nothing. */
type VideoProcessingJobData = ProcessVideoJobData | Record<string, never>;

/**
 * Consumes `process-video`: probe → allowlist → thumbnail → `ready`, or
 * `failed` with a reason (phase-03-videos/TD-08, TD-11, TD-13). Every status
 * write is guarded by `WHERE status = 'processing'`, so duplicate deliveries
 * are harmless.
 */
@Processor(VIDEO_PROCESSING_QUEUE)
export class VideoProcessor extends WorkerHost {
  private readonly logger = new Logger(VideoProcessor.name);

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly dataSource: DataSource,
    private readonly storage: StorageService,
    private readonly media: MediaProbeService,
    private readonly sweepService: VideosSweepService,
  ) {
    super();
  }

  async process(job: Job<VideoProcessingJobData>): Promise<void> {
    switch (job.name) {
      case PROCESS_VIDEO_JOB:
        return this.processVideo(job as Job<ProcessVideoJobData>);
      case SWEEP_ABANDONED_UPLOADS_JOB:
        await this.sweepService.sweep(new Date());
        return;
      default:
        throw new UnrecoverableError(`Unknown job name: ${job.name}`);
    }
  }

  private async processVideo(job: Job<ProcessVideoJobData>): Promise<void> {
    const { videoId } = job.data;
    const video = await this.videoRepository.findOneBy({ id: videoId });
    if (!video || video.status !== VideoStatus.PROCESSING) {
      this.logger.log(
        `Skipping ${job.id}: video ${videoId} is ${video?.status ?? 'gone'}`,
      );
      return;
    }

    const inputUrl = await this.storage.presignGetObject(
      video.storage_key,
      INTERNAL_READ_URL_TTL_SECONDS,
      { audience: 'internal' },
    );

    const metadata = await this.probeOrFail(video.id, inputUrl);
    const thumbnail = await this.media.extractThumbnail(
      inputUrl,
      thumbnailTimeSeconds(metadata.duration_seconds),
    );
    const thumbnailKey = thumbnailStorageKey(video.id);
    await this.storage.putObject(
      thumbnailKey,
      thumbnail,
      THUMBNAIL_CONTENT_TYPE,
    );

    await this.dataSource.transaction(async (manager) => {
      await manager
        .createQueryBuilder()
        .update(Video)
        .set({
          status: VideoStatus.READY,
          duration_seconds:
            metadata.duration_seconds === null
              ? null
              : metadata.duration_seconds.toFixed(3),
          width: metadata.width,
          height: metadata.height,
          container_format: metadata.container_format,
          video_codec: metadata.video_codec,
          audio_codec: metadata.audio_codec,
          thumbnail_key: thumbnailKey,
        })
        .where('id = :id AND status = :status', {
          id: video.id,
          status: VideoStatus.PROCESSING,
        })
        .execute();
    });
  }

  /**
   * Transient failures are retried by BullMQ; only the last attempt marks the
   * video `failed`. `attemptsMade` already counts the attempt that just failed.
   * Rejections were written by `process` before throwing `UnrecoverableError`.
   */
  @OnWorkerEvent('failed')
  async onFailed(
    job: Job<ProcessVideoJobData> | undefined,
    error: Error,
  ): Promise<void> {
    if (!job || job.name !== PROCESS_VIDEO_JOB) return;
    if (error instanceof UnrecoverableError) return;
    if (job.attemptsMade < (job.opts.attempts ?? 1)) return;

    try {
      await this.markFailed(job.data.videoId, PROCESSING_FAILED);
    } catch (err) {
      // Event listener: rethrowing would be an unhandled rejection. The video
      // stays `processing` and the sweep re-enqueues it (TD-11).
      this.logger.error(
        `Could not mark video ${job.data.videoId} as failed`,
        err instanceof Error ? err.stack : String(err),
      );
    }
  }

  private async probeOrFail(
    videoId: string,
    inputUrl: string,
  ): Promise<MediaMetadata> {
    let evaluation: ReturnType<typeof evaluateMedia>;
    try {
      evaluation = evaluateMedia(await this.media.probe(inputUrl));
    } catch (err) {
      if (err instanceof UnreadableMediaError) {
        await this.markFailed(videoId, UNREADABLE_MEDIA);
        throw new UnrecoverableError(err.message);
      }
      throw err; // timeouts and storage errors are retried
    }
    if (!evaluation.ok) {
      await this.markFailed(videoId, evaluation.failure_reason);
      throw new UnrecoverableError(evaluation.failure_reason);
    }
    return evaluation.metadata;
  }

  private async markFailed(
    videoId: string,
    reason: VideoFailureReason,
  ): Promise<void> {
    await this.videoRepository
      .createQueryBuilder()
      .update(Video)
      .set({ status: VideoStatus.FAILED, failure_reason: reason })
      .where('id = :id AND status = :status', {
        id: videoId,
        status: VideoStatus.PROCESSING,
      })
      .execute();
  }
}
