import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { configModuleOptions } from '../config/config-module.options';
import databaseConfig from '../config/database.config';
import { typeOrmOptionsFactory } from '../database/typeorm-options.factory';
import { MediaModule } from '../media/media.module';
import { QueueModule } from '../queue/queue.module';
import { StorageModule } from '../storage/storage.module';
import { Video } from '../videos/entities/video.entity';
import { Channel } from '../channels/entities/channel.entity';
import { User } from '../users/entities/user.entity';
import { SweepScheduler } from './sweep.scheduler';
import { VideoProcessor } from './video.processor';
import { VideosSweepService } from './videos-sweep.service';

/**
 * The `video-worker` application context: the only consumer of the
 * `video-processing` queue, with no HTTP server (phase-03-videos/TD-07).
 */
@Module({
  imports: [
    ConfigModule.forRoot(configModuleOptions),
    TypeOrmModule.forRootAsync({
      imports: [ConfigModule],
      inject: [databaseConfig.KEY],
      useFactory: typeOrmOptionsFactory,
    }),
    // `autoLoadEntities` needs the whole relation graph: Video → Channel ↔ User.
    TypeOrmModule.forFeature([Video, Channel, User]),
    QueueModule,
    StorageModule,
    MediaModule,
  ],
  providers: [VideoProcessor, VideosSweepService, SweepScheduler],
})
export class WorkerModule {}
