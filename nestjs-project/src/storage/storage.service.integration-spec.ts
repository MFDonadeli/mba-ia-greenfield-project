import { randomBytes } from 'node:crypto';
import {
  DeleteBucketCommand,
  DeleteObjectCommand,
  HeadBucketCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  S3Client,
  AbortMultipartUploadCommand,
} from '@aws-sdk/client-s3';
import { ConfigModule } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { S3_INTERNAL_CLIENT } from './storage.constants';
import { StorageModule } from './storage.module';
import { StorageService } from './storage.service';

jest.setTimeout(60_000);

const MiB = 1024 * 1024;
const uniqueBucket = (label: string) =>
  `streamtube-test-${label}-${Date.now()}-${randomBytes(3).toString('hex')}`;

const buildModule = async (
  bucket: string,
  nodeEnv?: string,
): Promise<TestingModule> => {
  const saved = {
    S3_BUCKET: process.env.S3_BUCKET,
    NODE_ENV: process.env.NODE_ENV,
  };
  process.env.S3_BUCKET = bucket;
  if (nodeEnv) process.env.NODE_ENV = nodeEnv;
  try {
    const module = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true }), StorageModule],
    }).compile();
    await module.init(); // runs StorageService.onModuleInit
    return module;
  } finally {
    process.env.S3_BUCKET = saved.S3_BUCKET;
    process.env.NODE_ENV = saved.NODE_ENV;
  }
};

const bucketExists = async (client: S3Client, bucket: string) => {
  try {
    await client.send(new HeadBucketCommand({ Bucket: bucket }));
    return true;
  } catch (err) {
    if (
      (err as { $metadata?: { httpStatusCode?: number } }).$metadata
        ?.httpStatusCode === 404
    ) {
      return false;
    }
    throw err;
  }
};

const emptyAndDeleteBucket = async (client: S3Client, bucket: string) => {
  if (!(await bucketExists(client, bucket))) return;
  const uploads = await client.send(
    new ListMultipartUploadsCommand({ Bucket: bucket }),
  );
  for (const u of uploads.Uploads ?? []) {
    await client.send(
      new AbortMultipartUploadCommand({
        Bucket: bucket,
        Key: u.Key,
        UploadId: u.UploadId,
      }),
    );
  }
  const objects = await client.send(
    new ListObjectsV2Command({ Bucket: bucket }),
  );
  for (const o of objects.Contents ?? []) {
    await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: o.Key }));
  }
  await client.send(new DeleteBucketCommand({ Bucket: bucket }));
};

describe('StorageService (integration, real MinIO)', () => {
  const bucket = uniqueBucket('storage');
  let module: TestingModule;
  let storage: StorageService;
  let client: S3Client;
  const extraBuckets: string[] = [];

  beforeAll(async () => {
    module = await buildModule(bucket);
    storage = module.get(StorageService);
    client = module.get<S3Client>(S3_INTERNAL_CLIENT);
  });

  afterAll(async () => {
    for (const b of [bucket, ...extraBuckets]) {
      await emptyAndDeleteBucket(client, b);
    }
    await module.close();
  });

  describe('bucket bootstrap', () => {
    it('should create the bucket on init outside production', async () => {
      expect(await bucketExists(client, bucket)).toBe(true);
    });

    it('should recreate a deleted bucket on the next init', async () => {
      const other = uniqueBucket('recreate');
      extraBuckets.push(other);
      const first = await buildModule(other);
      await first.close();
      await emptyAndDeleteBucket(client, other);
      expect(await bucketExists(client, other)).toBe(false);

      const second = await buildModule(other);
      await second.close();
      expect(await bucketExists(client, other)).toBe(true);
    });

    it('should not create the bucket when NODE_ENV=production', async () => {
      const prodBucket = uniqueBucket('prod');
      extraBuckets.push(prodBucket);
      const prod = await buildModule(prodBucket, 'production');
      await prod.close();
      expect(await bucketExists(client, prodBucket)).toBe(false);
    });

    it('should be idempotent when the bucket already exists', async () => {
      await expect(storage.ensureBucket()).resolves.toBeUndefined();
    });
  });

  describe('multipart upload through presigned part URLs', () => {
    const key = 'videos/storage-spec/original';
    const part1 = randomBytes(5 * MiB);
    const part2 = randomBytes(5 * MiB);
    const tail = randomBytes(1024);
    const whole = Buffer.concat([part1, part2, tail]);
    let uploadId: string;
    const etags: Record<number, string> = {};

    beforeAll(async () => {
      uploadId = await storage.createMultipartUpload(key, 'video/mp4');
    });

    it('should accept parts PUT to presigned URLs without checksum headers', async () => {
      const bodies: Record<number, Buffer> = { 1: part1, 2: part2, 3: tail };
      for (const partNumber of [1, 2, 3]) {
        const url = await storage.presignUploadPart(
          key,
          uploadId,
          partNumber,
          600,
        );
        expect(url).not.toMatch(/x-amz-checksum/i);
        expect(url).not.toMatch(/x-amz-sdk-checksum/i);

        const res = await fetch(url, {
          method: 'PUT',
          body: new Uint8Array(bodies[partNumber]),
        });
        expect(res.status).toBe(200);
        const etag = res.headers.get('etag');
        expect(etag).toBeTruthy();
        etags[partNumber] = etag!;
      }
    });

    it('should list every part in ascending order across several pages', async () => {
      const parts = await storage.listParts(key, uploadId, 1);
      expect(parts).toEqual([
        { partNumber: 1, sizeBytes: 5 * MiB, etag: etags[1] },
        { partNumber: 2, sizeBytes: 5 * MiB, etag: etags[2] },
        { partNumber: 3, sizeBytes: 1024, etag: etags[3] },
      ]);
    });

    it('should complete the upload even when parts are given out of order', async () => {
      await storage.completeMultipartUpload(key, uploadId, [
        { partNumber: 3, etag: etags[3] },
        { partNumber: 1, etag: etags[1] },
        { partNumber: 2, etag: etags[2] },
      ]);
    });

    it('should serve a Range request on the presigned GET URL with 206 and exactly 100 bytes', async () => {
      const url = await storage.presignGetObject(key, 600, {
        audience: 'public',
      });
      const res = await fetch(url, { headers: { Range: 'bytes=0-99' } });
      expect(res.status).toBe(206);
      const body = Buffer.from(await res.arrayBuffer());
      expect(body.length).toBe(100);
      expect(body.equals(whole.subarray(0, 100))).toBe(true);
    });

    it('should reflect contentDisposition in the response Content-Disposition header', async () => {
      const disposition = 'attachment; filename="a.mp4"';
      const url = await storage.presignGetObject(key, 600, {
        audience: 'internal',
        contentDisposition: disposition,
      });
      const res = await fetch(url, { headers: { Range: 'bytes=0-0' } });
      expect(res.headers.get('content-disposition')).toBe(disposition);
    });
  });

  describe('abort', () => {
    it('should not throw when aborting an upload that is already aborted', async () => {
      const key = 'videos/storage-spec-abort/original';
      const uploadId = await storage.createMultipartUpload(key, 'video/mp4');

      await storage.abortMultipartUpload(key, uploadId);
      await expect(
        storage.abortMultipartUpload(key, uploadId),
      ).resolves.toBeUndefined();

      const uploads = await client.send(
        new ListMultipartUploadsCommand({ Bucket: bucket, Prefix: key }),
      );
      expect((uploads.Uploads ?? []).map((u) => u.UploadId)).not.toContain(
        uploadId,
      );
    });
  });

  describe('putObject', () => {
    it('should store an object readable with its content type', async () => {
      const key = 'videos/storage-spec/thumbnail.jpg';
      await storage.putObject(
        key,
        Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
        'image/jpeg',
      );

      const url = await storage.presignGetObject(key, 60, {
        audience: 'internal',
      });
      const res = await fetch(url);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('image/jpeg');
    });
  });
});
