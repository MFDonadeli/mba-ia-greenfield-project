import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  DeleteObjectCommand,
  HeadObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import { Test, type TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { type Job, UnrecoverableError } from 'bullmq';
import { DataSource, type Repository } from 'typeorm';
import { Channel } from '../channels/entities/channel.entity';
import { S3_INTERNAL_CLIENT } from '../storage/storage.constants';
import { StorageService } from '../storage/storage.service';
import { cleanAllTables } from '../test/create-test-data-source';
import { User } from '../users/entities/user.entity';
import { Video, VideoStatus } from '../videos/entities/video.entity';
import { generatePublicId } from '../videos/public-id.util';
import type { ProcessVideoJobData } from '../videos/videos.types';
import { VideoProcessor } from './video.processor';
import { WorkerModule } from './worker.module';

const FIXTURES_DIR = join(__dirname, '..', '..', 'test', 'fixtures');

const makeJob = (videoId: string): Job<ProcessVideoJobData> =>
  ({
    id: `process-${videoId}`,
    name: 'process-video',
    data: { videoId },
    attemptsMade: 0,
    opts: { attempts: 3 },
  }) as Job<ProcessVideoJobData>;

describe('VideoProcessor (integration)', () => {
  let moduleRef: TestingModule;
  let processor: VideoProcessor;
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let storage: StorageService;
  let s3: S3Client;
  let channelId: string;
  const createdKeys: string[] = [];

  beforeAll(async () => {
    // Compiled but not initialized: `process(job)` is called directly and no
    // BullMQ Worker consumes the queue.
    moduleRef = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();

    processor = moduleRef.get(VideoProcessor);
    dataSource = moduleRef.get(DataSource);
    videoRepository = moduleRef.get(getRepositoryToken(Video));
    storage = moduleRef.get(StorageService);
    s3 = moduleRef.get(S3_INTERNAL_CLIENT);
    await storage.ensureBucket();
  }, 30000);

  afterAll(async () => {
    await moduleRef.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    const user = await dataSource.getRepository(User).save({
      email: 'worker_owner@example.com',
      password: 'hashed',
      is_confirmed: true,
    });
    const channel = await dataSource.getRepository(Channel).save({
      name: 'worker',
      nickname: 'worker-owner',
      user_id: user.id,
    });
    channelId = channel.id;
  });

  afterEach(async () => {
    for (const key of createdKeys.splice(0)) {
      await s3.send(
        new DeleteObjectCommand({ Bucket: storage.bucket, Key: key }),
      );
    }
  });

  /** A `processing` video whose stored original is the given fixture. */
  async function processingVideoWith(fixture: string): Promise<Video> {
    const id = randomUUID();
    const body = await readFile(join(FIXTURES_DIR, fixture));
    const storageKey = `videos/${id}/original`;
    await storage.putObject(storageKey, body, 'video/mp4');
    createdKeys.push(storageKey, `videos/${id}/thumbnail.jpg`);

    return videoRepository.save(
      videoRepository.create({
        id,
        public_id: generatePublicId(),
        channel_id: channelId,
        title: fixture,
        original_filename: fixture,
        mime_type: 'video/mp4',
        size_bytes: String(body.length),
        status: VideoStatus.PROCESSING,
        storage_key: storageKey,
        upload_id: null,
        part_size_bytes: 16777216,
        part_count: 1,
      }),
    );
  }

  it('should take sample.mp4 to ready with its metadata and a JPEG thumbnail', async () => {
    const video = await processingVideoWith('sample.mp4');

    await processor.process(makeJob(video.id));

    const ready = await videoRepository.findOneByOrFail({ id: video.id });
    expect(ready).toMatchObject({
      status: VideoStatus.READY,
      width: 320,
      height: 240,
      container_format: 'mp4',
      video_codec: 'h264',
      audio_codec: 'aac',
      thumbnail_key: `videos/${video.id}/thumbnail.jpg`,
      failure_reason: null,
    });
    expect(Number(ready.duration_seconds)).toBeCloseTo(2, 0);

    const head = await s3.send(
      new HeadObjectCommand({
        Bucket: storage.bucket,
        Key: `videos/${video.id}/thumbnail.jpg`,
      }),
    );
    expect(head.ContentType).toBe('image/jpeg');
    expect(head.ContentLength).toBeGreaterThan(0);
  }, 30000);

  it('should fail not-a-video.mp4 with UNREADABLE_MEDIA and an UnrecoverableError', async () => {
    const video = await processingVideoWith('not-a-video.mp4');

    await expect(processor.process(makeJob(video.id))).rejects.toBeInstanceOf(
      UnrecoverableError,
    );

    const failed = await videoRepository.findOneByOrFail({ id: video.id });
    expect(failed.status).toBe(VideoStatus.FAILED);
    expect(failed.failure_reason).toBe('UNREADABLE_MEDIA');
    expect(failed.thumbnail_key).toBeNull();
  }, 30000);

  it('should leave a ready video untouched when the job is delivered again', async () => {
    const video = await processingVideoWith('sample.mp4');
    await processor.process(makeJob(video.id));
    const before = await videoRepository.findOneByOrFail({ id: video.id });

    await processor.process(makeJob(video.id));

    const after = await videoRepository.findOneByOrFail({ id: video.id });
    expect(after).toEqual(before);
    expect(after.updated_at.getTime()).toBe(before.updated_at.getTime());
  }, 30000);
});
