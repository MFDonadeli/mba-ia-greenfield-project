import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, type OnApplicationBootstrap } from '@nestjs/common';
import type { Queue } from 'bullmq';
import {
  SWEEP_ABANDONED_UPLOADS_JOB,
  VIDEO_PROCESSING_QUEUE,
} from '../queue/queue.constants';
import { SWEEP_INTERVAL_MS } from './worker.constants';

/**
 * Registers the hourly `sweep-abandoned-uploads` job scheduler on every boot.
 * `upsertJobScheduler` is idempotent by scheduler id, so restarts never add a
 * second scheduler (phase-03-videos/TD-11).
 */
@Injectable()
export class SweepScheduler implements OnApplicationBootstrap {
  constructor(
    @InjectQueue(VIDEO_PROCESSING_QUEUE)
    private readonly queue: Queue,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.queue.upsertJobScheduler(
      SWEEP_ABANDONED_UPLOADS_JOB,
      { every: SWEEP_INTERVAL_MS },
      { name: SWEEP_ABANDONED_UPLOADS_JOB, data: {} },
    );
  }
}
