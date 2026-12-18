import { registerAs } from '@nestjs/config';

const toInt = (value: string | undefined, fallback: number): number =>
  value !== undefined && value !== '' ? parseInt(value, 10) : fallback;

export default registerAs('storage', () => {
  const endpoint = process.env.S3_ENDPOINT || undefined;
  return {
    endpoint,
    publicEndpoint: process.env.S3_PUBLIC_ENDPOINT || endpoint,
    region: process.env.S3_REGION || 'us-east-1',
    accessKeyId: process.env.S3_ACCESS_KEY_ID ?? '',
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? '',
    bucket: process.env.S3_BUCKET ?? '',
    forcePathStyle: process.env.S3_FORCE_PATH_STYLE === 'true',
    uploadMaxBytes: toInt(process.env.UPLOAD_MAX_BYTES, 10737418240),
    uploadPartSizeBytes: toInt(process.env.UPLOAD_PART_SIZE_BYTES, 16777216),
    uploadUrlTtlSeconds: toInt(process.env.UPLOAD_URL_TTL_SECONDS, 3600),
    playbackUrlTtlSeconds: toInt(process.env.PLAYBACK_URL_TTL_SECONDS, 21600),
  };
});
