import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DeleteObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { ConfigModule } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import appConfig from '../config/app.config';
import storageConfig from '../config/storage.config';
import { S3_INTERNAL_CLIENT } from '../storage/storage.constants';
import { StorageModule } from '../storage/storage.module';
import { StorageService } from '../storage/storage.service';
import { evaluateMedia, thumbnailTimeSeconds } from './media-allowlist';
import { MediaProbeService } from './media-probe.service';
import { MediaToolTimeoutError, UnreadableMediaError } from './media.errors';
import { MediaModule } from './media.module';

const FIXTURES_DIR = join(__dirname, '..', '..', 'test', 'fixtures');
const FIXTURES = {
  'sample.mp4': 'video/mp4',
  'sample.webm': 'video/webm',
  'sample.mov': 'video/quicktime',
  'not-a-video.mp4': 'video/mp4',
} as const;
type Fixture = keyof typeof FIXTURES;

/** Reads the frame size from the first JPEG SOFn marker. */
function jpegSize(jpeg: Buffer): { width: number; height: number } {
  let offset = 2;
  while (offset < jpeg.length) {
    const marker = jpeg[offset + 1];
    const length = jpeg.readUInt16BE(offset + 2);
    if (marker >= 0xc0 && marker <= 0xc3) {
      return {
        height: jpeg.readUInt16BE(offset + 5),
        width: jpeg.readUInt16BE(offset + 7),
      };
    }
    offset += 2 + length;
  }
  throw new Error('No SOF marker in JPEG');
}

describe('MediaProbeService (integration)', () => {
  let moduleRef: TestingModule;
  let media: MediaProbeService;
  let storage: StorageService;
  let s3: S3Client;
  const prefix = `test-fixtures/${randomUUID()}`;
  const urls = {} as Record<Fixture, string>;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [appConfig, storageConfig],
        }),
        StorageModule,
        MediaModule,
      ],
    }).compile();
    await moduleRef.init(); // ensures the bucket

    media = moduleRef.get(MediaProbeService);
    storage = moduleRef.get(StorageService);
    s3 = moduleRef.get(S3_INTERNAL_CLIENT);

    // Serve each fixture the way the worker reads videos: an internal
    // presigned GET over HTTP (phase-03-videos/TD-08).
    for (const [name, contentType] of Object.entries(FIXTURES)) {
      const key = `${prefix}/${name}`;
      await storage.putObject(
        key,
        await readFile(join(FIXTURES_DIR, name)),
        contentType,
      );
      urls[name as Fixture] = await storage.presignGetObject(key, 300, {
        audience: 'internal',
      });
    }
  }, 30000);

  afterAll(async () => {
    for (const name of Object.keys(FIXTURES)) {
      await s3.send(
        new DeleteObjectCommand({
          Bucket: storage.bucket,
          Key: `${prefix}/${name}`,
        }),
      );
    }
    await moduleRef.close();
  });

  it('should probe sample.mp4 as an accepted H.264/AAC MP4 of about 2 s', async () => {
    const probe = await media.probe(urls['sample.mp4']);
    const result = evaluateMedia(probe);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.metadata).toMatchObject({
      container_format: 'mp4',
      video_codec: 'h264',
      audio_codec: 'aac',
      width: 320,
      height: 240,
    });
    expect(result.metadata.duration_seconds).toBeCloseTo(2, 0);
  });

  it('should accept sample.webm as VP9/Opus WebM', async () => {
    const result = evaluateMedia(await media.probe(urls['sample.webm']));

    expect(result).toMatchObject({
      ok: true,
      metadata: {
        container_format: 'webm',
        video_codec: 'vp9',
        audio_codec: 'opus',
      },
    });
  });

  it('should reject sample.mov (QuickTime brand) with UNSUPPORTED_CONTAINER', async () => {
    const result = evaluateMedia(await media.probe(urls['sample.mov']));

    expect(result).toEqual({
      ok: false,
      failure_reason: 'UNSUPPORTED_CONTAINER',
    });
  });

  it('should fail not-a-video.mp4 with UNREADABLE_MEDIA', async () => {
    const error = await media
      .probe(urls['not-a-video.mp4'])
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(UnreadableMediaError);
    expect((error as UnreadableMediaError).failureReason).toBe(
      'UNREADABLE_MEDIA',
    );
    // The presigned URL is a credential: it must not leak into the message.
    expect((error as Error).message).not.toContain('X-Amz-Signature');
    expect((error as Error).message).toContain('<input>');
  });

  it('should extract a JPEG thumbnail of at most 640 px from sample.mp4', async () => {
    const result = evaluateMedia(await media.probe(urls['sample.mp4']));
    const at = thumbnailTimeSeconds(
      result.ok ? result.metadata.duration_seconds : null,
    );

    const jpeg = await media.extractThumbnail(urls['sample.mp4'], at);

    expect(jpeg[0]).toBe(0xff);
    expect(jpeg[1]).toBe(0xd8);
    const { width, height } = jpegSize(jpeg);
    expect(width).toBeLessThanOrEqual(640);
    expect(width).toBe(320); // never upscaled
    expect(height).toBe(240);
  });

  describe('with an input that never responds', () => {
    let server: Server;
    let stalledUrl: string;

    beforeAll(async () => {
      // Accepts the connection and never answers: a stalled storage read.
      server = createServer(() => undefined);
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      const { port } = server.address() as AddressInfo;
      stalledUrl = `http://127.0.0.1:${port}/stalled.mp4`;
    });

    afterAll(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    it('should kill ffprobe at the timeout instead of blocking', async () => {
      const started = Date.now();

      await expect(media.probe(stalledUrl, 1000)).rejects.toBeInstanceOf(
        MediaToolTimeoutError,
      );
      expect(Date.now() - started).toBeLessThan(5000);
    });

    it('should kill ffmpeg at the timeout instead of blocking', async () => {
      const started = Date.now();

      await expect(
        media.extractThumbnail(stalledUrl, 0, 1000),
      ).rejects.toBeInstanceOf(MediaToolTimeoutError);
      expect(Date.now() - started).toBeLessThan(5000);
    });
  });
});
