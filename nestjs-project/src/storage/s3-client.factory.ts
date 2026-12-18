import { S3Client } from '@aws-sdk/client-s3';
import { ConfigType } from '@nestjs/config';
import storageConfig from '../config/storage.config';

export const buildS3Client = (
  cfg: ConfigType<typeof storageConfig>,
  endpoint: string | undefined,
): S3Client =>
  new S3Client({
    endpoint,
    region: cfg.region,
    forcePathStyle: cfg.forcePathStyle,
    credentials: {
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
    },
    // Default is WHEN_SUPPORTED, which adds CRC checksums that presigned PUTs
    // from browsers/MinIO do not send (phase-03-videos/TD-14 Note).
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
