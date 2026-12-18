import { randomUUID } from 'node:crypto';
import { ListMultipartUploadsCommand, type S3Client } from '@aws-sdk/client-s3';
import { getQueueToken } from '@nestjs/bullmq';
import { Test, type TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { type Queue, Worker } from 'bullmq';
import { DataSource, type Repository } from 'typeorm';
import { Channel } from '../channels/entities/channel.entity';
import { VIDEO_PROCESSING_QUEUE } from '../queue/queue.constants';
import { S3_INTERNAL_CLIENT } from '../storage/storage.constants';
import { StorageService } from '../storage/storage.service';
import { cleanAllTables } from '../test/create-test-data-source';
import { User } from '../users/entities/user.entity';
import { Video, VideoStatus } from '../videos/entities/video.entity';
import { generatePublicId } from '../videos/public-id.util';
import type { ProcessVideoJobData } from '../videos/videos.types';
import { VideosSweepService } from './videos-sweep.service';
import { WorkerModule } from './worker.module';

const HOUR_MS = 60 * 60 * 1000;

describe('VideosSweepService (integration)', () => {
  let moduleRef: TestingModule;
  let sweepService: VideosSweepService;
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let storage: StorageService;
  let s3: S3Client;
  let queue: Queue<ProcessVideoJobData>;
  let channelId: string;
  const openUploads: { key: string; uploadId: string }[] = [];

  beforeAll(async () => {
    // Compiled, not initialized: no BullMQ Worker consumes the queue (which is
    // under the `bull-test` prefix from setup-queue-env.ts).
    moduleRef = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();

    sweepService = moduleRef.get(VideosSweepService);
    dataSource = moduleRef.get(DataSource);
    videoRepository = moduleRef.get(getRepositoryToken(Video));
    storage = moduleRef.get(StorageService);
    s3 = moduleRef.get(S3_INTERNAL_CLIENT);
    queue = moduleRef.get(getQueueToken(VIDEO_PROCESSING_QUEUE));
    await storage.ensureBucket();
  }, 30000);

  afterAll(async () => {
    await moduleRef.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    const user = await dataSource.getRepository(User).save({
      email: 'sweep_owner@example.com',
      password: 'hashed',
      is_confirmed: true,
    });
    const channel = await dataSource.getRepository(Channel).save({
      name: 'sweep',
      nickname: 'sweep-owner',
      user_id: user.id,
    });
    channelId = channel.id;
  });

  afterEach(async () => {
    for (const { key, uploadId } of openUploads.splice(0)) {
      await storage.abortMultipartUpload(key, uploadId);
    }
    const videos = await videoRepository.find({ select: { id: true } });
    for (const { id } of videos) {
      await (await queue.getJob(`process-${id}`))?.remove();
    }
  });

  async function insertVideo(
    status: VideoStatus,
    ageMs: number,
    uploadId: string | null = null,
    id: string = randomUUID(),
  ): Promise<Video> {
    const video = await videoRepository.save(
      videoRepository.create({
        id,
        public_id: generatePublicId(),
        channel_id: channelId,
        title: 'sweep',
        original_filename: 'sweep.mp4',
        mime_type: 'video/mp4',
        size_bytes: '1048576',
        status,
        storage_key: `videos/${id}/original`,
        upload_id: uploadId,
        part_size_bytes: 16777216,
        part_count: 1,
      }),
    );
    // `created_at` is set by the DB on insert; backdate it explicitly.
    await dataSource.query(
      `UPDATE videos SET created_at = now() - make_interval(secs => $2) WHERE id = $1`,
      [video.id, ageMs / 1000],
    );
    return video;
  }

  async function draftWithOpenUpload(ageMs: number): Promise<Video> {
    const id = randomUUID();
    const key = `videos/${id}/original`;
    const uploadId = await storage.createMultipartUpload(key, 'video/mp4');
    openUploads.push({ key, uploadId });
    return insertVideo(VideoStatus.DRAFT, ageMs, uploadId, id);
  }

  async function openUploadIds(key: string): Promise<string[]> {
    const { Uploads = [] } = await s3.send(
      new ListMultipartUploadsCommand({ Bucket: storage.bucket, Prefix: key }),
    );
    return Uploads.map((upload) => upload.UploadId ?? '');
  }

  it('should abort the multipart upload and delete a draft older than 24h', async () => {
    const stale = await draftWithOpenUpload(25 * HOUR_MS);

    await sweepService.sweep(new Date());

    expect(await videoRepository.findOneBy({ id: stale.id })).toBeNull();
    expect(await openUploadIds(stale.storage_key)).not.toContain(
      stale.upload_id,
    );
  });

  it('should keep a draft younger than 24h with the same upload id', async () => {
    const fresh = await draftWithOpenUpload(1 * HOUR_MS);

    await sweepService.sweep(new Date());

    const kept = await videoRepository.findOneByOrFail({ id: fresh.id });
    expect(kept.status).toBe(VideoStatus.DRAFT);
    expect(kept.upload_id).toBe(fresh.upload_id);
    expect(await openUploadIds(fresh.storage_key)).toContain(fresh.upload_id);
  });

  it('should enqueue process-{id} for a processing video with no job', async () => {
    const video = await insertVideo(VideoStatus.PROCESSING, HOUR_MS);

    await sweepService.sweep(new Date());

    const job = await queue.getJob(`process-${video.id}`);
    expect(job).toBeDefined();
    expect(job!.name).toBe('process-video');
    expect(job!.data).toEqual({ videoId: video.id });
    expect(job!.opts.attempts).toBe(3);
    expect(await job!.getState()).toBe('waiting');
  });

  it('should remove a residual failed job and enqueue it again', async () => {
    const video = await insertVideo(VideoStatus.PROCESSING, HOUR_MS);
    const jobId = `process-${video.id}`;
    await queue.add('process-video', { videoId: video.id }, { jobId });
    // Fail it through a manually driven worker (no processor, no autorun).
    const worker = new Worker(VIDEO_PROCESSING_QUEUE, null, {
      connection: queue.opts.connection,
      prefix: queue.opts.prefix,
      autorun: false,
    });
    try {
      const token = randomUUID();
      const fetched = await worker.getNextJob(token);
      expect(fetched?.id).toBe(jobId);
      await fetched.moveToFailed(new Error('boom'), token, false);
    } finally {
      await worker.close();
    }
    expect(await (await queue.getJob(jobId))!.getState()).toBe('failed');

    await sweepService.sweep(new Date());

    const requeued = await queue.getJob(jobId);
    expect(await requeued!.getState()).toBe('waiting');
    expect(requeued!.attemptsMade).toBe(0);
    expect(requeued!.failedReason).toBeFalsy();
  });

  it('should leave a processing video with a waiting job untouched', async () => {
    const video = await insertVideo(VideoStatus.PROCESSING, HOUR_MS);
    const jobId = `process-${video.id}`;
    const original = await queue.add(
      'process-video',
      { videoId: video.id },
      { jobId },
    );

    const result = await sweepService.sweep(new Date());

    expect(result.requeuedVideos).toBe(0);
    const job = await queue.getJob(jobId);
    expect(job!.timestamp).toBe(original.timestamp);
    expect(await job!.getState()).toBe('waiting');
  });
});
