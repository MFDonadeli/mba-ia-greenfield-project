import { S3Client } from '@aws-sdk/client-s3';
import { Inject, Module, OnApplicationShutdown } from '@nestjs/common';
import { ConfigModule, ConfigType } from '@nestjs/config';
import appConfig from '../config/app.config';
import storageConfig from '../config/storage.config';
import { buildS3Client } from './s3-client.factory';
import { S3_INTERNAL_CLIENT, S3_PUBLIC_CLIENT } from './storage.constants';
import { StorageService } from './storage.service';

@Module({
  imports: [
    ConfigModule.forFeature(storageConfig),
    ConfigModule.forFeature(appConfig),
  ],
  providers: [
    {
      provide: S3_INTERNAL_CLIENT,
      inject: [storageConfig.KEY],
      useFactory: (cfg: ConfigType<typeof storageConfig>) =>
        buildS3Client(cfg, cfg.endpoint),
    },
    {
      provide: S3_PUBLIC_CLIENT,
      inject: [storageConfig.KEY],
      useFactory: (cfg: ConfigType<typeof storageConfig>) =>
        buildS3Client(cfg, cfg.publicEndpoint),
    },
    StorageService,
  ],
  exports: [StorageService],
})
export class StorageModule implements OnApplicationShutdown {
  constructor(
    @Inject(S3_INTERNAL_CLIENT) private readonly internal: S3Client,
    @Inject(S3_PUBLIC_CLIENT) private readonly publicClient: S3Client,
  ) {}

  onApplicationShutdown(): void {
    this.internal.destroy();
    this.publicClient.destroy();
  }
}
