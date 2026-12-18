import { ConfigModule, type ConfigType } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import storageConfig from './storage.config';

const KEYS = [
  'S3_ENDPOINT',
  'S3_PUBLIC_ENDPOINT',
  'S3_FORCE_PATH_STYLE',
] as const;

const loadConfig = async (
  env: Partial<Record<(typeof KEYS)[number], string>>,
): Promise<ConfigType<typeof storageConfig>> => {
  for (const key of KEYS) {
    if (env[key] !== undefined) process.env[key] = env[key];
    else delete process.env[key];
  }

  const module = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({ ignoreEnvFile: true, load: [storageConfig] }),
    ],
  }).compile();

  const config = module.get<ConfigType<typeof storageConfig>>(
    storageConfig.KEY,
  );
  await module.close();
  return config;
};

describe('storageConfig', () => {
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));

  afterEach(() => {
    for (const key of KEYS) {
      if (saved[key] !== undefined) process.env[key] = saved[key];
      else delete process.env[key];
    }
  });

  it('should fall back publicEndpoint to endpoint when S3_PUBLIC_ENDPOINT is absent', async () => {
    const config = await loadConfig({ S3_ENDPOINT: 'http://minio:9000' });
    expect(config.endpoint).toBe('http://minio:9000');
    expect(config.publicEndpoint).toBe('http://minio:9000');
  });

  it('should keep a distinct publicEndpoint when S3_PUBLIC_ENDPOINT is set', async () => {
    const config = await loadConfig({
      S3_ENDPOINT: 'http://minio:9000',
      S3_PUBLIC_ENDPOINT: 'http://localhost:9000',
    });
    expect(config.endpoint).toBe('http://minio:9000');
    expect(config.publicEndpoint).toBe('http://localhost:9000');
  });

  it('should map S3_FORCE_PATH_STYLE=true to forcePathStyle true', async () => {
    const config = await loadConfig({ S3_FORCE_PATH_STYLE: 'true' });
    expect(config.forcePathStyle).toBe(true);
  });

  it('should map S3_FORCE_PATH_STYLE=false or absent to forcePathStyle false', async () => {
    expect(
      (await loadConfig({ S3_FORCE_PATH_STYLE: 'false' })).forcePathStyle,
    ).toBe(false);
    expect((await loadConfig({})).forcePathStyle).toBe(false);
  });
});
