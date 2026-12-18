import { S3Client } from '@aws-sdk/client-s3';
import { ConfigModule } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { S3_INTERNAL_CLIENT, S3_PUBLIC_CLIENT } from './storage.constants';
import { StorageModule } from './storage.module';
import { StorageService } from './storage.service';

describe('StorageModule', () => {
  const savedPublic = process.env.S3_PUBLIC_ENDPOINT;
  let module: TestingModule;

  beforeAll(async () => {
    process.env.S3_PUBLIC_ENDPOINT = 'http://localhost:9000';
    // compile() resolves the DI graph without running onModuleInit,
    // so no bucket bootstrap / network call happens here.
    module = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true }), StorageModule],
    }).compile();
  });

  afterAll(async () => {
    process.env.S3_PUBLIC_ENDPOINT = savedPublic;
    await module.close();
  });

  it('should resolve StorageService', () => {
    expect(module.get(StorageService)).toBeInstanceOf(StorageService);
  });

  it('should resolve two distinct S3 clients bound to the internal and public endpoints', async () => {
    const internal = module.get<S3Client>(S3_INTERNAL_CLIENT);
    const publicClient = module.get<S3Client>(S3_PUBLIC_CLIENT);

    expect(internal).toBeInstanceOf(S3Client);
    expect(publicClient).toBeInstanceOf(S3Client);
    expect(internal).not.toBe(publicClient);

    const internalEndpoint = await internal.config.endpoint!();
    const publicEndpoint = await publicClient.config.endpoint!();
    expect(internalEndpoint.hostname).toBe('minio');
    expect(publicEndpoint.hostname).toBe('localhost');
  });

  it('should configure both clients with WHEN_REQUIRED checksums', async () => {
    for (const token of [S3_INTERNAL_CLIENT, S3_PUBLIC_CLIENT]) {
      const client = module.get<S3Client>(token);
      expect(await client.config.requestChecksumCalculation()).toBe(
        'WHEN_REQUIRED',
      );
      expect(await client.config.responseChecksumValidation()).toBe(
        'WHEN_REQUIRED',
      );
    }
  });
});
