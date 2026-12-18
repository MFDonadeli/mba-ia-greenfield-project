import { getQueueToken } from '@nestjs/bullmq';
import { ConfigModule } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { Queue } from 'bullmq';
import { QueueModule } from './queue.module';
import { VIDEO_PROCESSING_QUEUE } from './queue.constants';

describe('QueueModule', () => {
  let module: TestingModule;
  let queue: Queue;

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true }), QueueModule],
    }).compile();
    queue = module.get<Queue>(getQueueToken(VIDEO_PROCESSING_QUEUE));
  });

  afterAll(async () => {
    await queue.obliterate({ force: true });
    await module.close();
  });

  it('should resolve the video-processing queue under the test prefix', () => {
    expect(queue).toBeInstanceOf(Queue);
    expect(queue.name).toBe(VIDEO_PROCESSING_QUEUE);
    expect(queue.opts.prefix).toBe('bull-test');
  });

  it('should add a job to valkey under bull-test:video-processing:*', async () => {
    const job = await queue.add('queue-module-spec', { probe: true });

    expect(queue.toKey(job.id!)).toBe(
      `bull-test:${VIDEO_PROCESSING_QUEUE}:${job.id}`,
    );
    const stored = await queue.getJob(job.id!);
    expect(stored?.data).toEqual({ probe: true });
  });

  it('should keep test jobs invisible to a queue on the default bull prefix', async () => {
    const job = await queue.add(
      'queue-module-spec',
      { probe: true },
      { jobId: `queue-module-spec-${Date.now()}` },
    );

    const defaultQueue = new Queue(VIDEO_PROCESSING_QUEUE, {
      connection: {
        host: process.env.REDIS_HOST,
        port: Number(process.env.REDIS_PORT),
      },
    });
    try {
      expect(defaultQueue.toKey('x')).toBe(`bull:${VIDEO_PROCESSING_QUEUE}:x`);
      expect(await defaultQueue.getJob(job.id!)).toBeUndefined();
    } finally {
      await defaultQueue.close();
    }
  });
});
