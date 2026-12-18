import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DeleteObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource, Repository } from 'typeorm';
import { AppModule } from '../src/app.module';
import { Channel } from '../src/channels/entities/channel.entity';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import { MailService } from '../src/mail/mail.service';
import { S3_INTERNAL_CLIENT } from '../src/storage/storage.constants';
import { StorageService } from '../src/storage/storage.service';
import { cleanAllTables } from '../src/test/create-test-data-source';
import { User } from '../src/users/entities/user.entity';
import { Video, VideoStatus } from '../src/videos/entities/video.entity';
import { generatePublicId } from '../src/videos/public-id.util';

interface ErrorBody {
  statusCode: number;
  error: string;
  message: string | string[];
}

interface VideoBody {
  public_id: string;
  title: string;
  original_filename: string;
  mime_type: string;
  size_bytes: number;
  status: string;
  duration_seconds: number | null;
  width: number | null;
  height: number | null;
  container_format: string | null;
  video_codec: string | null;
  audio_codec: string | null;
  failure_reason: string | null;
  thumbnail_url: string | null;
  created_at: string;
  updated_at: string;
}

interface SignedUrlBody {
  url: string;
  expires_at: string;
}

const PASSWORD = 'password123';
const PLAYBACK_TTL_SECONDS = Number(
  process.env.PLAYBACK_URL_TTL_SECONDS ?? 21600,
);
const ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const SAMPLE_MP4 = readFileSync(join(__dirname, 'fixtures', 'sample.mp4'));
// Smallest JPEG framing: SOI, an APP0 JFIF segment, EOI. Only the stored
// Content-Type matters to these tests.
const THUMBNAIL_JPEG = Buffer.from(
  'ffd8ffe000104a46494600010100000100010000ffd9',
  'hex',
);

describe('videos-read', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let throttlerStorage: ThrottlerStorageService;
  let storage: StorageService;
  let s3: S3Client;
  let tokenA: string;
  let tokenB: string;
  let vProcessing: Video;
  let vReady: Video;
  let vFailed: Video;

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
    storage = app.get(StorageService);
    s3 = app.get(S3_INTERNAL_CLIENT);
  }, 30000);

  afterAll(async () => {
    // Seeded `processing` rows have no job; leaving them would let the live
    // video-worker's hourly sweep re-enqueue them.
    await cleanAllTables(dataSource);
    await app.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    throttlerStorage.storage.clear();
    tokenA = await registerConfirmAndLogin('owner@example.com');
    tokenB = await registerConfirmAndLogin('other@example.com');

    const channelA = await channelOf('owner@example.com');
    vProcessing = await seedVideo(channelA.id, {
      status: VideoStatus.PROCESSING,
    });
    vFailed = await seedVideo(channelA.id, {
      status: VideoStatus.FAILED,
      failure_reason: 'UNREADABLE_MEDIA',
    });
    vReady = await seedReadyVideo(channelA.id);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    for (const key of [vReady.storage_key, vReady.thumbnail_key ?? '']) {
      await s3.send(
        new DeleteObjectCommand({ Bucket: storage.bucket, Key: key }),
      );
    }
  });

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

  async function channelOf(email: string): Promise<Channel> {
    const user = await dataSource
      .getRepository(User)
      .findOneByOrFail({ email });
    return dataSource
      .getRepository(Channel)
      .findOneByOrFail({ user_id: user.id });
  }

  /** Seeds a row straight through the repository: no worker, no job. */
  async function seedVideo(
    channelId: string,
    fields: Partial<Video>,
  ): Promise<Video> {
    const id = randomUUID();
    return videoRepository.save(
      videoRepository.create({
        id,
        public_id: generatePublicId(),
        channel_id: channelId,
        title: 'clip',
        original_filename: 'clip.mp4',
        mime_type: 'video/mp4',
        size_bytes: String(SAMPLE_MP4.length),
        storage_key: `videos/${id}/original`,
        upload_id: null,
        thumbnail_key: null,
        part_size_bytes: 16777216,
        part_count: 1,
        ...fields,
      }),
    );
  }

  async function seedReadyVideo(channelId: string): Promise<Video> {
    const video = await seedVideo(channelId, {
      status: VideoStatus.READY,
      title: 'Férias 2026',
      original_filename: 'Férias 2026.mp4',
      duration_seconds: '2.000',
      width: 320,
      height: 240,
      container_format: 'mp4',
      video_codec: 'h264',
      audio_codec: 'aac',
    });
    const thumbnailKey = `videos/${video.id}/thumbnail.jpg`;
    await storage.putObject(video.storage_key, SAMPLE_MP4, 'video/mp4');
    await storage.putObject(thumbnailKey, THUMBNAIL_JPEG, 'image/jpeg');
    await videoRepository.update(video.id, { thumbnail_key: thumbnailKey });
    return videoRepository.findOneByOrFail({ id: video.id });
  }

  const readRoutes = (publicId: string): string[] => [
    `/videos/${publicId}`,
    `/videos/${publicId}/playback-url`,
    `/videos/${publicId}/download-url`,
  ];

  // 1. Consultar o vídeo (GET /videos/:publicId)

  it('consultar-video-nao-pronto-sem-thumbnail', async () => {
    const processing = await http()
      .get(`/videos/${vProcessing.public_id}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    const body = processing.body as VideoBody;
    expect(body).toMatchObject({
      public_id: vProcessing.public_id,
      title: 'clip',
      original_filename: 'clip.mp4',
      mime_type: 'video/mp4',
      size_bytes: SAMPLE_MP4.length,
      status: 'processing',
      failure_reason: null,
      thumbnail_url: null,
      duration_seconds: null,
      width: null,
      height: null,
      container_format: null,
      video_codec: null,
      audio_codec: null,
    });
    expect(typeof body.size_bytes).toBe('number');
    expect(body.created_at).toMatch(ISO_8601);
    expect(body.updated_at).toMatch(ISO_8601);

    const failed = await http()
      .get(`/videos/${vFailed.public_id}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    expect(failed.body).toMatchObject({
      status: 'failed',
      failure_reason: 'UNREADABLE_MEDIA',
      thumbnail_url: null,
    });
  });

  it('consultar-video-pronto-com-thumbnail-assinada', async () => {
    const res = await http()
      .get(`/videos/${vReady.public_id}`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    const body = res.body as VideoBody;
    expect(body).toMatchObject({
      status: 'ready',
      width: 320,
      height: 240,
      container_format: 'mp4',
      video_codec: 'h264',
      audio_codec: 'aac',
    });
    expect(body.thumbnail_url).toEqual(expect.any(String));
    expect(body.thumbnail_url!.startsWith(process.env.S3_ENDPOINT!)).toBe(true);
    expect(body.thumbnail_url).toContain('X-Amz-Signature');

    const thumbnail = await fetch(body.thumbnail_url!);
    await thumbnail.arrayBuffer();
    expect(thumbnail.status).toBe(200);
    expect(thumbnail.headers.get('content-type')).toBe('image/jpeg');
  });

  // 2. URL de reprodução (GET /videos/:publicId/playback-url)

  it('playback-url-permite-range-206', async () => {
    const before = Date.now();
    const res = await http()
      .get(`/videos/${vReady.public_id}/playback-url`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    const { url, expires_at } = res.body as SignedUrlBody;
    expect(expires_at).toMatch(ISO_8601);
    const expected = before + PLAYBACK_TTL_SECONDS * 1000;
    expect(Math.abs(Date.parse(expires_at) - expected)).toBeLessThan(5000);

    const media = await fetch(url, { headers: { Range: 'bytes=0-1023' } });
    expect(media.status).toBe(206);
    expect(media.headers.get('content-range')).toMatch(/^bytes 0-1023\//);
    const bytes = Buffer.from(await media.arrayBuffer());
    expect(bytes.length).toBe(1024);
    expect(bytes.equals(SAMPLE_MP4.subarray(0, 1024))).toBe(true);
  });

  it('playback-url-de-video-nao-pronto-retorna-409', async () => {
    for (const video of [vProcessing, vFailed]) {
      const res = await http()
        .get(`/videos/${video.public_id}/playback-url`)
        .set('Authorization', `Bearer ${tokenA}`)
        .expect(409);
      expect((res.body as ErrorBody).error).toBe('VIDEO_NOT_READY');
    }
  });

  // 3. URL de download (GET /videos/:publicId/download-url)

  it('download-url-traz-content-disposition-com-nome-original', async () => {
    const res = await http()
      .get(`/videos/${vReady.public_id}/download-url`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    const { url, expires_at } = res.body as SignedUrlBody;
    expect(expires_at).toMatch(ISO_8601);

    const file = await fetch(url);
    await file.arrayBuffer();
    expect(file.status).toBe(200);
    const disposition = file.headers.get('content-disposition') ?? '';
    expect(disposition.startsWith('attachment')).toBe(true);
    expect(disposition).toContain(`filename*=UTF-8''F%C3%A9rias%202026.mp4`);
    expect(disposition).toMatch(/filename="[\x20-\x7e]+"/);
  });

  it('download-url-de-video-nao-pronto-retorna-409', async () => {
    const res = await http()
      .get(`/videos/${vProcessing.public_id}/download-url`)
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(409);
    expect((res.body as ErrorBody).error).toBe('VIDEO_NOT_READY');
  });

  // 4. Autorização das rotas de leitura

  it('leitura-por-nao-dono-ou-id-inexistente-retorna-404-identico', async () => {
    const notOwned: ErrorBody[] = [];
    for (const route of readRoutes(vReady.public_id)) {
      const res = await http()
        .get(route)
        .set('Authorization', `Bearer ${tokenB}`)
        .expect(404);
      notOwned.push(res.body as ErrorBody);
    }
    const unknown: ErrorBody[] = [];
    for (const route of readRoutes('AAAAAAAAAAA')) {
      const res = await http()
        .get(route)
        .set('Authorization', `Bearer ${tokenA}`)
        .expect(404);
      unknown.push(res.body as ErrorBody);
    }

    for (const body of [...notOwned, ...unknown]) {
      expect(body.error).toBe('VIDEO_NOT_FOUND');
    }
    // Same envelope either way: nothing tells "someone else's" from "absent".
    expect(notOwned).toEqual(unknown);
  });

  it('leitura-sem-token-retorna-401', async () => {
    for (const route of readRoutes(vReady.public_id)) {
      await http().get(route).expect(401);
    }
  });
});
