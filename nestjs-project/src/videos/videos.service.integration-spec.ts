import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  DeleteObjectCommand,
  HeadObjectCommand,
  ListMultipartUploadsCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import { getQueueToken } from '@nestjs/bullmq';
import { ConfigModule } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { TypeOrmModule, getRepositoryToken } from '@nestjs/typeorm';
import type { Queue } from 'bullmq';
import { DataSource, type Repository } from 'typeorm';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { Channel } from '../channels/entities/channel.entity';
import appConfig from '../config/app.config';
import queueConfig from '../config/queue.config';
import storageConfig from '../config/storage.config';
import { VIDEO_PROCESSING_QUEUE } from '../queue/queue.constants';
import { S3_INTERNAL_CLIENT } from '../storage/storage.constants';
import { StorageService } from '../storage/storage.service';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { User } from '../users/entities/user.entity';
import { Video, VideoStatus } from './entities/video.entity';
import { generatePublicId } from './public-id.util';
import { VideosModule } from './videos.module';
import { VideosService } from './videos.service';
import type { ProcessVideoJobData } from './videos.types';

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];
const PART_SIZE = 5 * 1024 * 1024; // S3 minimum, keeps the test fast
const TAIL_SIZE = 1024;
const TOTAL_SIZE = 2 * PART_SIZE + TAIL_SIZE; // 2 full parts + tail → 3 parts

describe('VideosService (integration)', () => {
  let moduleRef: TestingModule;
  let service: VideosService;
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let queue: Queue<ProcessVideoJobData>;
  let s3: S3Client;
  let bucket: string;
  let previousPartSize: string | undefined;
  let userId: string;
  const createdVideoIds: string[] = [];

  beforeAll(async () => {
    // `storage` config is read when the module compiles.
    previousPartSize = process.env.UPLOAD_PART_SIZE_BYTES;
    process.env.UPLOAD_PART_SIZE_BYTES = String(PART_SIZE);

    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [appConfig, storageConfig, queueConfig],
        }),
        TypeOrmModule.forRoot(
          createTestDataSource(ALL_ENTITIES, { synchronize: false }).options,
        ),
        VideosModule,
      ],
    }).compile();
    await moduleRef.init(); // StorageModule ensures the bucket on init

    service = moduleRef.get(VideosService);
    dataSource = moduleRef.get(DataSource);
    videoRepository = moduleRef.get(getRepositoryToken(Video));
    queue = moduleRef.get(getQueueToken(VIDEO_PROCESSING_QUEUE));
    s3 = moduleRef.get(S3_INTERNAL_CLIENT);
    bucket = moduleRef.get(StorageService).bucket;
  }, 30000);

  afterAll(async () => {
    if (previousPartSize === undefined) {
      delete process.env.UPLOAD_PART_SIZE_BYTES;
    } else {
      process.env.UPLOAD_PART_SIZE_BYTES = previousPartSize;
    }
    await moduleRef.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    const user = await dataSource.getRepository(User).save({
      email: 'video_owner@example.com',
      password: 'hashed',
      is_confirmed: true,
    });
    await dataSource.getRepository(Channel).save({
      name: 'owner',
      nickname: 'video-owner',
      user_id: user.id,
    });
    userId = user.id;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    for (const id of createdVideoIds.splice(0)) {
      const job = await queue.getJob(`process-${id}`);
      await job?.remove();
      await s3.send(
        new DeleteObjectCommand({
          Bucket: bucket,
          Key: `videos/${id}/original`,
        }),
      );
    }
  });

  async function inProgressUploadIds(): Promise<string[]> {
    const out = await s3.send(
      new ListMultipartUploadsCommand({ Bucket: bucket, Prefix: 'videos/' }),
    );
    return (out.Uploads ?? []).map((u) => u.UploadId ?? '');
  }

  async function initiate(): Promise<Video> {
    const { public_id } = await service.initiateUpload(userId, {
      filename: 'clip.mp4',
      mime_type: 'video/mp4',
      size_bytes: TOTAL_SIZE,
    });
    const video = await videoRepository.findOneByOrFail({ public_id });
    createdVideoIds.push(video.id);
    return video;
  }

  async function putParts(video: Video, partNumbers: number[]): Promise<void> {
    const { urls } = await service.signUploadParts(
      userId,
      video.public_id,
      partNumbers,
    );
    for (const { part_number, url } of urls) {
      const size = part_number < video.part_count ? PART_SIZE : TAIL_SIZE;
      const res = await fetch(url, {
        method: 'PUT',
        body: new Uint8Array(Buffer.alloc(size, part_number)),
      });
      expect(res.status).toBe(200);
    }
  }

  it('should take a 3-part upload from draft to processing and enqueue process-{id}', async () => {
    const video = await initiate();
    expect(video.part_size_bytes).toBe(PART_SIZE);
    expect(video.part_count).toBe(3);

    await putParts(video, [1, 2, 3]);
    const { parts } = await service.listUploadedParts(userId, video.public_id);
    expect(parts.map((p) => [p.part_number, p.size_bytes])).toEqual([
      [1, PART_SIZE],
      [2, PART_SIZE],
      [3, TAIL_SIZE],
    ]);

    const result = await service.completeUpload(userId, video.public_id);

    expect(result.status).toBe(VideoStatus.PROCESSING);
    const stored = await videoRepository.findOneByOrFail({ id: video.id });
    expect(stored.status).toBe(VideoStatus.PROCESSING);
    expect(stored.upload_id).toBeNull();

    const job = await queue.getJob(`process-${video.id}`);
    expect(job?.name).toBe('process-video');
    expect(job?.data).toEqual({ videoId: video.id });
    expect(job?.opts.attempts).toBe(3);
    expect(job?.opts.backoff).toEqual({ type: 'exponential', delay: 30000 });

    const head = await s3.send(
      new HeadObjectCommand({ Bucket: bucket, Key: video.storage_key }),
    );
    expect(head.ContentLength).toBe(TOTAL_SIZE);
  }, 30000);

  it('should keep the video in draft and enqueue nothing when the tail part is missing', async () => {
    const video = await initiate();
    await putParts(video, [1, 2]);

    await expect(
      service.completeUpload(userId, video.public_id),
    ).rejects.toMatchObject({ errorCode: 'UPLOAD_INCOMPLETE' });

    const stored = await videoRepository.findOneByOrFail({ id: video.id });
    expect(stored.status).toBe(VideoStatus.DRAFT);
    expect(stored.upload_id).toBe(video.upload_id);
    expect(await queue.getJob(`process-${video.id}`)).toBeUndefined();
    await service.abortUpload(userId, video.public_id);
  }, 30000);

  it('should delete the draft row and the multipart upload on abort', async () => {
    const video = await initiate();
    await putParts(video, [1]);

    await service.abortUpload(userId, video.public_id);

    expect(await videoRepository.findOneBy({ id: video.id })).toBeNull();
    expect(await inProgressUploadIds()).not.toContain(video.upload_id);
  }, 30000);

  it('should abort the multipart upload when the draft row cannot be saved', async () => {
    const before = await inProgressUploadIds();
    jest
      .spyOn(videoRepository, 'save')
      .mockRejectedValueOnce(new Error('db unavailable'));

    await expect(
      service.initiateUpload(userId, {
        filename: 'clip.mp4',
        mime_type: 'video/mp4',
        size_bytes: TOTAL_SIZE,
      }),
    ).rejects.toThrow('db unavailable');

    expect(await inProgressUploadIds()).toEqual(before);
    expect(await videoRepository.count()).toBe(0);
  });

  describe('read URLs (real MinIO)', () => {
    const SAMPLE = join(
      __dirname,
      '..',
      '..',
      'test',
      'fixtures',
      'sample.mp4',
    );

    async function readyVideo(): Promise<{ video: Video; bytes: Buffer }> {
      const bytes = await readFile(SAMPLE);
      const id = randomUUID();
      const storageKey = `videos/${id}/original`;
      await moduleRef
        .get(StorageService)
        .putObject(storageKey, bytes, 'video/mp4');
      createdVideoIds.push(id);
      const channel = await dataSource
        .getRepository(Channel)
        .findOneByOrFail({ user_id: userId });
      const video = await videoRepository.save(
        videoRepository.create({
          id,
          public_id: generatePublicId(),
          channel_id: channel.id,
          title: 'Férias 2026',
          original_filename: 'Férias 2026.mp4',
          mime_type: 'video/mp4',
          size_bytes: String(bytes.length),
          status: VideoStatus.READY,
          storage_key: storageKey,
          upload_id: null,
          part_size_bytes: PART_SIZE,
          part_count: 1,
        }),
      );
      return { video, bytes };
    }

    it('should serve the first 1024 bytes as 206 through the playback URL', async () => {
      const { video, bytes } = await readyVideo();

      const { url } = await service.getPlaybackUrl(userId, video.public_id);
      const res = await fetch(url, { headers: { Range: 'bytes=0-1023' } });

      expect(res.status).toBe(206);
      expect(res.headers.get('content-range')).toBe(
        `bytes 0-1023/${bytes.length}`,
      );
      const body = Buffer.from(await res.arrayBuffer());
      expect(body.equals(bytes.subarray(0, 1024))).toBe(true);
    });

    it('should return Content-Disposition attachment with the original name through the download URL', async () => {
      const { video } = await readyVideo();

      const { url } = await service.getDownloadUrl(userId, video.public_id);
      const res = await fetch(url);
      await res.arrayBuffer();

      expect(res.status).toBe(200);
      expect(res.headers.get('content-disposition')).toBe(
        `attachment; filename="Ferias 2026.mp4"; filename*=UTF-8''F%C3%A9rias%202026.mp4`,
      );
    });
  });
});
