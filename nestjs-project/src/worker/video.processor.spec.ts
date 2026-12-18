import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { type Job, UnrecoverableError } from 'bullmq';
import { DataSource } from 'typeorm';
import { MediaProbeService } from '../media/media-probe.service';
import { MediaToolTimeoutError } from '../media/media.errors';
import type { FfprobeOutput } from '../media/media.types';
import { StorageService } from '../storage/storage.service';
import { Video, VideoStatus } from '../videos/entities/video.entity';
import type { ProcessVideoJobData } from '../videos/videos.types';
import { VideoProcessor } from './video.processor';
import { VideosSweepService } from './videos-sweep.service';

const VIDEO_ID = 'video-1';

interface QueryBuilderMock {
  update: jest.Mock<QueryBuilderMock, []>;
  set: jest.Mock<QueryBuilderMock, [Partial<Video>]>;
  where: jest.Mock<QueryBuilderMock, [string, Record<string, unknown>]>;
  execute: jest.Mock<Promise<{ affected: number }>, []>;
}

function makeJob(
  overrides: Partial<Job<ProcessVideoJobData>> = {},
): Job<ProcessVideoJobData> {
  return {
    id: `process-${VIDEO_ID}`,
    name: 'process-video',
    data: { videoId: VIDEO_ID },
    attemptsMade: 0,
    opts: { attempts: 3 },
    ...overrides,
  } as Job<ProcessVideoJobData>;
}

const MOV_PROBE: FfprobeOutput = {
  format: {
    format_name: 'mov,mp4,m4a,3gp,3g2,mj2',
    duration: '2',
    tags: { major_brand: 'qt  ' },
  },
  streams: [{ codec_type: 'video', codec_name: 'h264' }],
};

describe('VideoProcessor', () => {
  let processor: VideoProcessor;
  const setCalls: Partial<Video>[] = [];
  const queryBuilder = {} as QueryBuilderMock;
  Object.assign(queryBuilder, {
    update: jest.fn(() => queryBuilder),
    set: jest.fn((values: Partial<Video>) => {
      setCalls.push(values);
      return queryBuilder;
    }),
    where: jest.fn(() => queryBuilder),
    execute: jest.fn(() => Promise.resolve({ affected: 1 })),
  });
  const videoRepository = {
    findOneBy: jest.fn(),
    createQueryBuilder: jest.fn(() => queryBuilder),
  };
  const storage = {
    presignGetObject: jest.fn(() => Promise.resolve('http://minio/internal')),
    putObject: jest.fn(),
  };
  const media = { probe: jest.fn(), extractThumbnail: jest.fn() };
  const sweepService = {
    sweep: jest.fn(() =>
      Promise.resolve({ deletedDrafts: 0, requeuedVideos: 0 }),
    ),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    setCalls.length = 0;
    videoRepository.findOneBy.mockResolvedValue(
      Object.assign(new Video(), {
        id: VIDEO_ID,
        status: VideoStatus.PROCESSING,
        storage_key: `videos/${VIDEO_ID}/original`,
      }),
    );

    const moduleRef = await Test.createTestingModule({
      providers: [
        VideoProcessor,
        { provide: getRepositoryToken(Video), useValue: videoRepository },
        { provide: DataSource, useValue: { transaction: jest.fn() } },
        { provide: StorageService, useValue: storage },
        { provide: MediaProbeService, useValue: media },
        { provide: VideosSweepService, useValue: sweepService },
      ],
    }).compile();
    processor = moduleRef.get(VideoProcessor);
  });

  describe('process', () => {
    it('should reject a job with an unknown name as unrecoverable', async () => {
      await expect(
        processor.process(makeJob({ name: 'something-else' })),
      ).rejects.toBeInstanceOf(UnrecoverableError);
      expect(videoRepository.findOneBy).not.toHaveBeenCalled();
    });

    it('should dispatch sweep-abandoned-uploads to the sweep service', async () => {
      await processor.process(
        makeJob({ name: 'sweep-abandoned-uploads', data: {} as never }),
      );

      expect(sweepService.sweep).toHaveBeenCalledWith(expect.any(Date));
      expect(videoRepository.findOneBy).not.toHaveBeenCalled();
    });

    it('should mark a rejected input failed with its reason and stop retries', async () => {
      media.probe.mockResolvedValue(MOV_PROBE);

      await expect(processor.process(makeJob())).rejects.toBeInstanceOf(
        UnrecoverableError,
      );
      expect(setCalls).toEqual([
        { status: VideoStatus.FAILED, failure_reason: 'UNSUPPORTED_CONTAINER' },
      ]);
      expect(media.extractThumbnail).not.toHaveBeenCalled();
    });

    it('should rethrow a probe timeout as retryable without touching the row', async () => {
      const timeout = new MediaToolTimeoutError('ffprobe', 30000);
      media.probe.mockRejectedValue(timeout);

      const error = await processor.process(makeJob()).catch((e: unknown) => e);

      expect(error).toBe(timeout);
      expect(error).not.toBeInstanceOf(UnrecoverableError);
      expect(setCalls).toEqual([]);
    });
  });

  describe('onFailed', () => {
    it.each([1, 2])(
      'should leave the video processing after attempt %d of 3 (BullMQ retries)',
      async (attemptsMade) => {
        await processor.onFailed(makeJob({ attemptsMade }), new Error('boom'));

        expect(setCalls).toEqual([]);
      },
    );

    it('should mark the video failed with PROCESSING_FAILED after the last attempt', async () => {
      await processor.onFailed(makeJob({ attemptsMade: 3 }), new Error('boom'));

      expect(setCalls).toEqual([
        { status: VideoStatus.FAILED, failure_reason: 'PROCESSING_FAILED' },
      ]);
      expect(queryBuilder.where).toHaveBeenCalledWith(
        'id = :id AND status = :status',
        { id: VIDEO_ID, status: VideoStatus.PROCESSING },
      );
    });

    it('should never overwrite the reason of an UnrecoverableError already handled', async () => {
      await processor.onFailed(
        makeJob({ attemptsMade: 1 }),
        new UnrecoverableError('UNREADABLE_MEDIA'),
      );
      await processor.onFailed(
        makeJob({ attemptsMade: 3 }),
        new UnrecoverableError('UNSUPPORTED_CONTAINER'),
      );

      expect(setCalls).toEqual([]);
    });

    it('should log instead of throwing when the failed write itself fails', async () => {
      queryBuilder.execute.mockRejectedValueOnce(new Error('db down'));
      const logError = jest
        .spyOn(processor['logger'], 'error')
        .mockImplementation(() => undefined);

      await expect(
        processor.onFailed(makeJob({ attemptsMade: 3 }), new Error('boom')),
      ).resolves.toBeUndefined();
      expect(logError).toHaveBeenCalled();
    });
  });
});
