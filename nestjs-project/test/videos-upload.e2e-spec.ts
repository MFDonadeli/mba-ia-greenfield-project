import {
  DeleteObjectCommand,
  HeadObjectCommand,
  ListMultipartUploadsCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import { getQueueToken } from '@nestjs/bullmq';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import type { Queue } from 'bullmq';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource, Repository } from 'typeorm';
import { AppModule } from '../src/app.module';
import { Channel } from '../src/channels/entities/channel.entity';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import { MailService } from '../src/mail/mail.service';
import { VIDEO_PROCESSING_QUEUE } from '../src/queue/queue.constants';
import { S3_INTERNAL_CLIENT } from '../src/storage/storage.constants';
import { StorageService } from '../src/storage/storage.service';
import { cleanAllTables } from '../src/test/create-test-data-source';
import { Video } from '../src/videos/entities/video.entity';
import { thumbnailStorageKey } from '../src/videos/videos.constants';
import type { ProcessVideoJobData } from '../src/videos/videos.types';

interface ErrorBody {
  statusCode: number;
  error: string;
  message: string | string[];
}

interface InitiateBody {
  public_id: string;
  status: string;
  part_size_bytes: number;
  part_count: number;
  url_ttl_seconds: number;
}

interface PartUrlsBody {
  urls: { part_number: number; url: string }[];
  expires_at: string;
}

interface PartsBody {
  parts: { part_number: number; size_bytes: number; etag: string }[];
}

const MIB = 1024 * 1024;
const PART_SIZE = 16 * MIB; // default UPLOAD_PART_SIZE_BYTES
const TWO_PART_SIZE = PART_SIZE + 1024; // 16 MiB + 1 KiB → part_count 2
const PASSWORD = 'password123';

describe('videos-upload', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let throttlerStorage: ThrottlerStorageService;
  let queue: Queue<ProcessVideoJobData>;
  let s3: S3Client;
  let storage: StorageService;
  let tokenA: string;
  let tokenB: string;

  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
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
    videoRepository = dataSource.getRepository(Video);
    throttlerStorage =
      moduleFixture.get<ThrottlerStorageService>(ThrottlerStorage);
    queue = app.get(getQueueToken(VIDEO_PROCESSING_QUEUE));
    s3 = app.get(S3_INTERNAL_CLIENT);
    storage = app.get(StorageService);
  }, 30000);

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    throttlerStorage.storage.clear();
    tokenA = await registerConfirmAndLogin('owner@example.com');
    tokenB = await registerConfirmAndLogin('other@example.com');
  });

  // Release what each test left in storage and in the shared `bull` queue.
  // The `video-worker` service may be consuming the same queue: wait for it
  // to release the job before removing it, then delete the stored objects.
  afterEach(async () => {
    jest.restoreAllMocks();
    const videos = await videoRepository.find();
    for (const video of videos) {
      await removeJobWhenSettled(`process-${video.id}`);
      if (video.upload_id) {
        await storage.abortMultipartUpload(video.storage_key, video.upload_id);
      }
      for (const key of [video.storage_key, thumbnailStorageKey(video.id)]) {
        await s3.send(
          new DeleteObjectCommand({ Bucket: storage.bucket, Key: key }),
        );
      }
    }
  });

  async function removeJobWhenSettled(jobId: string): Promise<void> {
    const deadline = Date.now() + 15000;
    for (;;) {
      const job = await queue.getJob(jobId);
      if (!job) return;
      if ((await job.getState()) !== 'active') {
        await job.remove();
        return;
      }
      if (Date.now() > deadline) {
        throw new Error(`Job ${jobId} still active after 15s`);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  async function registerConfirmAndLogin(email: string): Promise<string> {
    let token = '';
    jest
      .spyOn(app.get(MailService), 'sendConfirmationEmail')
      .mockImplementationOnce((_email, _name, t) => {
        token = t;
        return Promise.resolve();
      });
    await http()
      .post('/auth/register')
      .send({ email, password: PASSWORD })
      .expect(201);
    await http().get('/auth/confirm-email').query({ token }).expect(204);
    const res = await http()
      .post('/auth/login')
      .send({ email, password: PASSWORD })
      .expect(200);
    return (res.body as { access_token: string }).access_token;
  }

  async function initiate(token: string, sizeBytes: number) {
    const res = await http()
      .post('/videos')
      .set('Authorization', `Bearer ${token}`)
      .send({
        filename: 'a.mp4',
        mime_type: 'video/mp4',
        size_bytes: sizeBytes,
      })
      .expect(201);
    const body = res.body as InitiateBody;
    const video = await videoRepository.findOneByOrFail({
      public_id: body.public_id,
    });
    return { body, video };
  }

  async function signParts(publicId: string, partNumbers: number[]) {
    const res = await http()
      .post(`/videos/${publicId}/upload/part-urls`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ part_numbers: partNumbers })
      .expect(200);
    return res.body as PartUrlsBody;
  }

  /** PUTs each part straight to storage, without checksum headers. */
  async function uploadParts(
    publicId: string,
    sizes: Record<number, number>,
  ): Promise<Record<number, string>> {
    const partNumbers = Object.keys(sizes).map(Number);
    const { urls } = await signParts(publicId, partNumbers);
    const etags: Record<number, string> = {};
    for (const { part_number, url } of urls) {
      const res = await fetch(url, {
        method: 'PUT',
        body: new Uint8Array(Buffer.alloc(sizes[part_number], part_number)),
      });
      expect(res.status).toBe(200);
      const etag = res.headers.get('etag');
      expect(etag).toBeTruthy();
      etags[part_number] = etag ?? '';
    }
    return etags;
  }

  const complete = (publicId: string) =>
    http()
      .post(`/videos/${publicId}/upload/complete`)
      .set('Authorization', `Bearer ${tokenA}`);

  async function jobsForVideo(videoId: string) {
    const jobs = await queue.getJobs([
      'waiting',
      'prioritized',
      'delayed',
      'active',
      'completed',
      'failed',
    ]);
    return jobs.filter((job) => job?.data?.videoId === videoId);
  }

  // 1. Iniciar upload (POST /videos)

  it('iniciar-upload-cria-rascunho', async () => {
    const res = await http()
      .post('/videos')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ filename: 'a.mp4', mime_type: 'video/mp4', size_bytes: 20000000 })
      .expect(201);

    const body = res.body as InitiateBody;
    expect(body.public_id).toMatch(/^[A-Za-z0-9_-]{11}$/);
    expect(body.status).toBe('draft');
    expect(body.part_size_bytes).toBe(PART_SIZE);
    expect(body.part_count).toBe(2);
    expect(Number.isInteger(body.url_ttl_seconds)).toBe(true);
    expect(body.url_ttl_seconds).toBeGreaterThan(0);

    const video = await videoRepository.findOneByOrFail({
      public_id: body.public_id,
    });
    const channelA = await dataSource.getRepository(Channel).findOneOrFail({
      where: { user: { email: 'owner@example.com' } },
      relations: { user: true },
    });
    expect(video.status).toBe('draft');
    expect(video.title).toBe('a');
    expect(video.original_filename).toBe('a.mp4');
    expect(video.size_bytes).toBe('20000000');
    expect(video.upload_id).not.toBeNull();
    expect(video.storage_key).toBe(`videos/${video.id}/original`);
    expect(video.channel_id).toBe(channelA.id);
  });

  it('iniciar-upload-rejeita-entrada-invalida', async () => {
    const valid = { filename: 'a.mp4', mime_type: 'video/mp4', size_bytes: 1 };

    const pdf = await http()
      .post('/videos')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ ...valid, mime_type: 'application/pdf' })
      .expect(415);
    expect((pdf.body as ErrorBody).error).toBe('UNSUPPORTED_MEDIA_TYPE');

    const tooLarge = await http()
      .post('/videos')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ ...valid, size_bytes: 10737418241 })
      .expect(400);
    expect((tooLarge.body as ErrorBody).error).toBe('UPLOAD_TOO_LARGE');

    const noFilename = await http()
      .post('/videos')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ mime_type: 'video/mp4', size_bytes: 1 })
      .expect(400);
    expect((noFilename.body as ErrorBody).error).toBe('VALIDATION_ERROR');

    expect(await videoRepository.count()).toBe(0);
  });

  // 2. Autorização das rotas de upload

  it('rotas-de-upload-sem-token-retornam-401', async () => {
    const { body } = await initiate(tokenA, MIB);
    const id = body.public_id;

    await http().post('/videos').send({}).expect(401);
    await http()
      .post(`/videos/${id}/upload/part-urls`)
      .send({ part_numbers: [1] })
      .expect(401);
    await http().get(`/videos/${id}/upload/parts`).expect(401);
    await http().post(`/videos/${id}/upload/complete`).expect(401);
    await http().delete(`/videos/${id}/upload`).expect(401);
  });

  it('rotas-de-upload-de-outro-usuario-retornam-404', async () => {
    const { body, video } = await initiate(tokenA, MIB);
    const id = body.public_id;
    const asB = `Bearer ${tokenB}`;

    const responses = [
      await http()
        .post(`/videos/${id}/upload/part-urls`)
        .set('Authorization', asB)
        .send({ part_numbers: [1] }),
      await http().get(`/videos/${id}/upload/parts`).set('Authorization', asB),
      await http()
        .post(`/videos/${id}/upload/complete`)
        .set('Authorization', asB),
      await http().delete(`/videos/${id}/upload`).set('Authorization', asB),
    ];
    for (const res of responses) {
      expect(res.status).toBe(404);
      expect((res.body as ErrorBody).error).toBe('VIDEO_NOT_FOUND');
    }

    const unknown = await http()
      .get('/videos/AAAAAAAAAAA/upload/parts')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(404);
    const malformed = await http()
      .get('/videos/abc/upload/parts')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(404);
    // Same body as for the non-owner: existence is not revealed.
    expect(unknown.body).toEqual(responses[1].body);
    expect(malformed.body).toEqual(responses[1].body);

    const after = await videoRepository.findOneByOrFail({ id: video.id });
    expect(after.status).toBe('draft');
    expect(after.upload_id).toBe(video.upload_id);
  });

  // 3. Emitir URLs de partes, enviar e listar

  it('part-urls-rejeita-numero-de-parte-invalido', async () => {
    const { body } = await initiate(tokenA, TWO_PART_SIZE);
    expect(body.part_count).toBe(2);

    const zero = await http()
      .post(`/videos/${body.public_id}/upload/part-urls`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ part_numbers: [0] })
      .expect(400);
    expect((zero.body as ErrorBody).error).toBe('VALIDATION_ERROR');

    const aboveCount = await http()
      .post(`/videos/${body.public_id}/upload/part-urls`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ part_numbers: [3] })
      .expect(400);
    expect((aboveCount.body as ErrorBody).error).toBe('INVALID_PART_NUMBER');
  });

  it('partes-enviadas-aparecem-na-listagem', async () => {
    const { body } = await initiate(tokenA, TWO_PART_SIZE);

    const signed = await signParts(body.public_id, [1, 2]);
    expect(signed.urls.map((u) => u.part_number)).toEqual([1, 2]);
    for (const { url } of signed.urls) {
      expect(url.startsWith(process.env.S3_ENDPOINT ?? '')).toBe(true);
    }
    expect(new Date(signed.expires_at).toISOString()).toBe(signed.expires_at);
    expect(Date.parse(signed.expires_at)).toBeGreaterThan(Date.now());

    const etags = await uploadParts(body.public_id, {
      1: PART_SIZE,
      2: 1024,
    });

    const res = await http()
      .get(`/videos/${body.public_id}/upload/parts`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    expect((res.body as PartsBody).parts).toEqual([
      { part_number: 1, size_bytes: PART_SIZE, etag: etags[1] },
      { part_number: 2, size_bytes: 1024, etag: etags[2] },
    ]);
  }, 30000);

  // 4. Concluir upload

  it('concluir-com-parte-faltando-retorna-409', async () => {
    const { body, video } = await initiate(tokenA, TWO_PART_SIZE);
    await uploadParts(body.public_id, { 1: PART_SIZE });

    const res = await complete(body.public_id).expect(409);
    expect((res.body as ErrorBody).error).toBe('UPLOAD_INCOMPLETE');

    const after = await videoRepository.findOneByOrFail({ id: video.id });
    expect(after.status).toBe('draft');
    expect(after.upload_id).toBe(video.upload_id);
    expect(await queue.getJob(`process-${video.id}`)).toBeUndefined();
  }, 30000);

  it('concluir-com-todas-as-partes-enfileira-processamento', async () => {
    const { body, video } = await initiate(tokenA, TWO_PART_SIZE);
    await uploadParts(body.public_id, { 1: PART_SIZE, 2: 1024 });

    const res = await complete(body.public_id).expect(202);
    expect(res.body).toEqual({
      public_id: body.public_id,
      status: 'processing',
    });

    const after = await videoRepository.findOneByOrFail({ id: video.id });
    expect(after.upload_id).toBeNull();
    // A running video-worker on the same `bull` prefix may already have failed
    // the job (the bytes are not a video); the suite does not depend on it.
    expect(['processing', 'failed']).toContain(after.status);

    const job = await queue.getJob(`process-${video.id}`);
    expect(job).toBeDefined();
    expect(job?.name).toBe('process-video');
    expect(job?.data).toEqual({ videoId: video.id });
    expect(job?.opts.attempts).toBe(3);
    expect(job?.opts.backoff).toEqual({ type: 'exponential', delay: 30000 });

    const head = await s3.send(
      new HeadObjectCommand({
        Bucket: storage.bucket,
        Key: `videos/${video.id}/original`,
      }),
    );
    expect(head.ContentLength).toBe(TWO_PART_SIZE);
  }, 30000);

  it('concluir-duas-vezes-retorna-409-sem-novo-job', async () => {
    const { body, video } = await initiate(tokenA, TWO_PART_SIZE);
    await uploadParts(body.public_id, { 1: PART_SIZE, 2: 1024 });
    await complete(body.public_id).expect(202);
    const first = await queue.getJob(`process-${video.id}`);

    const res = await complete(body.public_id).expect(409);
    expect((res.body as ErrorBody).error).toBe('INVALID_VIDEO_STATUS');

    const again = await queue.getJob(`process-${video.id}`);
    expect(again?.timestamp).toBe(first?.timestamp);
    expect(await jobsForVideo(video.id)).toHaveLength(1);
  }, 30000);

  // 5. Abortar upload

  it('abortar-remove-rascunho-e-multipart', async () => {
    const { body, video } = await initiate(tokenA, TWO_PART_SIZE);
    await uploadParts(body.public_id, { 1: PART_SIZE });

    const res = await http()
      .delete(`/videos/${body.public_id}/upload`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(204);
    expect(res.text).toBe('');

    expect(
      await videoRepository.findOneBy({ public_id: body.public_id }),
    ).toBeNull();

    const uploads = await s3.send(
      new ListMultipartUploadsCommand({
        Bucket: storage.bucket,
        Prefix: `videos/${video.id}/`,
      }),
    );
    expect((uploads.Uploads ?? []).map((u) => u.UploadId)).not.toContain(
      video.upload_id,
    );

    const parts = await http()
      .get(`/videos/${body.public_id}/upload/parts`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(404);
    expect((parts.body as ErrorBody).error).toBe('VIDEO_NOT_FOUND');
  }, 30000);
});
