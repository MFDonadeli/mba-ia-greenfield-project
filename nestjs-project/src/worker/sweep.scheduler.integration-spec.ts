import { getQueueToken } from '@nestjs/bullmq';
import { ConfigModule } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import type { Queue } from 'bullmq';
import { configModuleOptions } from '../config/config-module.options';
import {
  SWEEP_ABANDONED_UPLOADS_JOB,
  VIDEO_PROCESSING_QUEUE,
} from '../queue/queue.constants';
import { QueueModule } from '../queue/queue.module';
import { SweepScheduler } from './sweep.scheduler';

/** Boots the scheduler for real (init runs `onApplicationBootstrap`). */
async function bootScheduler(): Promise<TestingModule> {
  const moduleRef = await Test.createTestingModule({
    imports: [ConfigModule.forRoot(configModuleOptions), QueueModule],
    providers: [SweepScheduler],
  }).compile();
  await moduleRef.init();
  return moduleRef;
}

describe('SweepScheduler (integration)', () => {
  let queue: Queue;
  const modules: TestingModule[] = [];

  async function removeSchedulerAndItsJobs(): Promise<void> {
    await queue.removeJobScheduler(SWEEP_ABANDONED_UPLOADS_JOB);
    // An `every` scheduler's first job is waiting right away and outlives
    // removeJobScheduler; no worker runs here, so remove it explicitly.
    const jobs = await queue.getJobs(['waiting', 'delayed']);
    for (const job of jobs) {
      if (job.name === SWEEP_ABANDONED_UPLOADS_JOB) await job.remove();
    }
  }

  beforeAll(async () => {
    modules.push(await bootScheduler());
    queue = modules[0].get<Queue>(getQueueToken(VIDEO_PROCESSING_QUEUE));
    await removeSchedulerAndItsJobs();
  }, 30000);

  afterAll(async () => {
    await removeSchedulerAndItsJobs();
    for (const moduleRef of modules) await moduleRef.close();
  });

  it('should register exactly one hourly scheduler across two bootstraps', async () => {
    modules.push(await bootScheduler());
    modules.push(await bootScheduler());

    const schedulers = await queue.getJobSchedulers();

    expect(queue.opts.prefix).toBe('bull-test');
    expect(schedulers).toHaveLength(1);
    expect(schedulers[0]).toMatchObject({
      key: SWEEP_ABANDONED_UPLOADS_JOB,
      name: SWEEP_ABANDONED_UPLOADS_JOB,
      every: 3600000,
    });
  }, 30000);
});
