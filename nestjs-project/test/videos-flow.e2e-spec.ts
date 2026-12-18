import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DeleteObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { getQueueToken } from '@nestjs/bullmq';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import type { Queue } from 'bullmq';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import { MailService } from '../src/mail/mail.service';
import {
  SWEEP_ABANDONED_UPLOADS_JOB,
  VIDEO_PROCESSING_QUEUE,
} from '../src/queue/queue.constants';
import { S3_INTERNAL_CLIENT } from '../src/storage/storage.constants';
import { StorageService } from '../src/storage/storage.service';
import { cleanAllTables } from '../src/test/create-test-data-source';
import { Video } from '../src/videos/entities/video.entity';
import { PUBLIC_ID_PATTERN } from '../src/videos/videos.constants';

/**
 * Phase 03 deliverables against the real stack: this suite plays the client
 * (HTTP + presigned URLs against MinIO) and the Compose `video-worker`
 * consumes the queue. No WorkerModule runs in process: it would compete with
 * the real worker for the same queue and database (phase-03-videos/TD-12).
 */

interface InitiateBody {
  public_id: string;
  status: string;
  part_size_bytes: number;
  part_count: number;
}

interface VideoBody {
  public_id: string;
  status: string;
  failure_reason: string | null;
  duration_seconds: number | null;
  width: number | null;
  height: number | null;
  thumbnail_url: string | null;
}

const PASSWORD = 'password123';
const MIB = 1024 * 1024;
const PART_SIZE = 5 * MIB; // S3 minimum: an 11 MiB blob becomes 3 parts
const POLL_INTERVAL_MS = 500;
const POLL_LIMIT_MS = 60_000;
const SAMPLE_MP4 = readFileSync(join(__dirname, 'fixtures', 'sample.mp4'));
const WORKER_DOWN =
  'video-worker não está rodando — docker compose up -d video-worker';

jest.setTimeout(90_000);

describe('videos-flow', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let throttlerStorage: ThrottlerStorageService;
  let queue: Queue;
  let storage: StorageService;
  let s3: S3Client;
  let token: string;
  let previousPartSize: string | undefined;
  const publicIds: string[] = [];
  const partCounts = new Map<string, number>();

  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    // The `storage` config factory runs when AppModule compiles.
    previousPartSize = process.env.UPLOAD_PART_SIZE_BYTES;
    process.env.UPLOAD_PART_SIZE_BYTES = String(PART_SIZE);

    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(
      new DomainExceptionFilter(),
      new ValidationExceptionFilter(),
    );
    await app.init();

    dataSource = moduleFixture.get(DataSource);
    throttlerStorage =
      moduleFixture.get<ThrottlerStorageService>(ThrottlerStorage);
    queue = app.get(getQueueToken(VIDEO_PROCESSING_QUEUE));
    storage = app.get(StorageService);
    s3 = app.get(S3_INTERNAL_CLIENT);

    await assertVideoWorkerIsConsuming();

    await cleanAllTables(dataSource);
    throttlerStorage.storage.clear();
    token = await registerConfirmAndLogin('flow@example.com');
  }, 30_000);

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      const videos = await dataSource.getRepository(Video).find();
      for (const video of videos) {
        await removeJobWhenSettled(`process-${video.id}`);
        for (const key of [video.storage_key, video.thumbnail_key]) {
          if (key) {
            await s3.send(
              new DeleteObjectCommand({ Bucket: storage.bucket, Key: key }),
            );
          }
        }
      }
      await cleanAllTables(dataSource);
    }
    await app?.close();
    if (previousPartSize === undefined) {
      delete process.env.UPLOAD_PART_SIZE_BYTES;
    } else {
      process.env.UPLOAD_PART_SIZE_BYTES = previousPartSize;
    }
  });

  /**
   * The SI-03.8 scheduler proves the worker booted at least once; it stays in
   * Valkey after the worker stops, so a connected worker is checked as well.
   */
  async function assertVideoWorkerIsConsuming(): Promise<void> {
    const schedulers = await queue.getJobSchedulers();
    const hasSweep = schedulers.some(
      (s) => s.key === SWEEP_ABANDONED_UPLOADS_JOB,
    );
    const workers = await queue.getWorkersCount();
    if (!hasSweep || workers === 0) {
      throw new Error(WORKER_DOWN);
    }
  }

  async function registerConfirmAndLogin(email: string): Promise<string> {
    let confirmation = '';
    jest
      .spyOn(app.get(MailService), 'sendConfirmationEmail')
      .mockImplementationOnce((_email, _name, t) => {
        confirmation = t;
        return Promise.resolve();
      });
    await http()
      .post('/auth/register')
      .send({ email, password: PASSWORD })
      .expect(201);
    await http()
      .get('/auth/confirm-email')
      .query({ token: confirmation })
      .expect(204);
    const res = await http()
      .post('/auth/login')
      .send({ email, password: PASSWORD })
      .expect(200);
    return (res.body as { access_token: string }).access_token;
  }

  async function removeJobWhenSettled(jobId: string): Promise<void> {
    const deadline = Date.now() + 15_000;
    for (;;) {
      const job = await queue.getJob(jobId);
      if (!job) return;
      if ((await job.getState()) !== 'active') {
        await job.remove();
        return;
      }
      if (Date.now() > deadline) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  /** Client-side multipart upload: initiate → part URLs → PUT → complete. */
  async function uploadThroughApi(
    filename: string,
    bytes: Buffer,
  ): Promise<string> {
    const initiated = await http()
      .post('/videos')
      .set('Authorization', `Bearer ${token}`)
      .send({ filename, mime_type: 'video/mp4', size_bytes: bytes.length })
      .expect(201);
    const { public_id, status, part_size_bytes, part_count } =
      initiated.body as InitiateBody;
    expect(status).toBe('draft');
    publicIds.push(public_id);
    partCounts.set(public_id, part_count);

    const partNumbers = Array.from({ length: part_count }, (_, i) => i + 1);
    const signed = await http()
      .post(`/videos/${public_id}/upload/part-urls`)
      .set('Authorization', `Bearer ${token}`)
      .send({ part_numbers: partNumbers })
      .expect(200);
    const { urls } = signed.body as {
      urls: { part_number: number; url: string }[];
    };
    for (const { part_number, url } of urls) {
      const start = (part_number - 1) * part_size_bytes;
      const chunk = bytes.subarray(start, start + part_size_bytes);
      const res = await fetch(url, {
        method: 'PUT',
        body: new Uint8Array(chunk),
      });
      expect(res.status).toBe(200);
    }

    const completed = await http()
      .post(`/videos/${public_id}/upload/complete`)
      .set('Authorization', `Bearer ${token}`)
      .expect(202);
    expect((completed.body as { status: string }).status).toBe('processing');
    return public_id;
  }

  /** Polls GET /videos/:publicId every 500 ms, up to 60 s, until terminal. */
  async function pollUntilTerminal(publicId: string): Promise<VideoBody> {
    const deadline = Date.now() + POLL_LIMIT_MS;
    for (;;) {
      // The global throttler (10 req/min per route) would answer 429 to a
      // long poll; the client contract under test is not rate limiting.
      throttlerStorage.storage.clear();
      const res = await http()
        .get(`/videos/${publicId}`)
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      const body = res.body as VideoBody;
      if (body.status === 'ready' || body.status === 'failed') return body;
      expect(body.status).toBe('processing');
      if (Date.now() > deadline) {
        throw new Error(
          `Video ${publicId} still ${body.status} after ${POLL_LIMIT_MS} ms`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    }
  }

  it('upload-multipart-de-sample-mp4-chega-a-ready-com-streaming-e-download', async () => {
    const publicId = await uploadThroughApi('Férias 2026.mp4', SAMPLE_MP4);

    const ready = await pollUntilTerminal(publicId);
    expect(ready).toMatchObject({
      status: 'ready',
      failure_reason: null,
      width: 320,
      height: 240,
    });
    expect(ready.duration_seconds).toBeCloseTo(2, 0);
    expect(ready.thumbnail_url).toEqual(expect.any(String));

    const playback = await http()
      .get(`/videos/${publicId}/playback-url`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    const partial = await fetch((playback.body as { url: string }).url, {
      headers: { Range: 'bytes=0-1023' },
    });
    expect(partial.status).toBe(206);
    expect(partial.headers.get('content-range')).toBe(
      `bytes 0-1023/${SAMPLE_MP4.length}`,
    );
    expect((await partial.arrayBuffer()).byteLength).toBe(1024);

    const download = await http()
      .get(`/videos/${publicId}/download-url`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    const file = await fetch((download.body as { url: string }).url);
    expect(file.status).toBe(200);
    expect(Buffer.from(await file.arrayBuffer()).equals(SAMPLE_MP4)).toBe(true);
    const disposition = file.headers.get('content-disposition') ?? '';
    expect(disposition.startsWith('attachment')).toBe(true);
    expect(disposition).toContain(`filename*=UTF-8''F%C3%A9rias%202026.mp4`);
  });

  it('upload-de-3-partes-nao-video-chega-a-failed-unreadable-media', async () => {
    // 11 MiB of non-video bytes declared as video/mp4: 5 MiB + 5 MiB + 1 MiB.
    const blob = Buffer.alloc(11 * MIB, 0x5a);

    const publicId = await uploadThroughApi('not-a-video.mp4', blob);
    expect(partCounts.get(publicId)).toBe(3);

    const failed = await pollUntilTerminal(publicId);
    expect(failed).toMatchObject({
      status: 'failed',
      failure_reason: 'UNREADABLE_MEDIA',
      thumbnail_url: null,
    });
  });

  it('public-ids-da-suite-tem-11-caracteres-e-sao-distintos', () => {
    expect(publicIds).toHaveLength(2);
    for (const id of publicIds) {
      expect(id).toMatch(PUBLIC_ID_PATTERN);
      expect(id).toHaveLength(11);
    }
    expect(new Set(publicIds).size).toBe(publicIds.length);
  });
});
