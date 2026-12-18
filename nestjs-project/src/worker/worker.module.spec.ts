import { getQueueToken } from '@nestjs/bullmq';
import { Test } from '@nestjs/testing';
import type { Queue } from 'bullmq';
import { VIDEO_PROCESSING_QUEUE } from '../queue/queue.constants';
import { VideoProcessor } from './video.processor';
import { WorkerModule } from './worker.module';

describe('WorkerModule', () => {
  it('should compile with the processor registered and no controllers', async () => {
    // Compiled, not initialized: no BullMQ Worker starts. The queue is also
    // under the test prefix (setup-queue-env.ts), never the video-worker's.
    const module = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();

    expect(module.get(VideoProcessor)).toBeInstanceOf(VideoProcessor);
    expect(Reflect.getMetadata('controllers', WorkerModule) ?? []).toEqual([]);
    const queue = module.get<Queue>(getQueueToken(VIDEO_PROCESSING_QUEUE));
    expect(queue.opts.prefix).toBe('bull-test');

    await module.close();
  }, 30000);
});
