import { getQueueToken } from '@nestjs/bullmq';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { QueryFailedError } from 'typeorm';
import { Channel } from '../channels/entities/channel.entity';
import storageConfig from '../config/storage.config';
import { VIDEO_PROCESSING_QUEUE } from '../queue/queue.constants';
import { StorageService, type StoredPart } from '../storage/storage.service';
import { Video, VideoStatus } from './entities/video.entity';
import {
  InvalidPartNumberException,
  InvalidVideoStatusException,
  UnsupportedMediaTypeException,
  UploadIncompleteException,
  UploadTooLargeException,
  VideoNotFoundException,
  VideoNotReadyException,
} from './videos.exceptions';
import { VideosService } from './videos.service';

const USER_ID = 'user-1';
const CHANNEL_ID = 'channel-1';
const PUBLIC_ID = 'AAAAAAAAAAA';
const PART_SIZE = 16777216;

const config = {
  uploadMaxBytes: 10737418240,
  uploadPartSizeBytes: PART_SIZE,
  uploadUrlTtlSeconds: 3600,
  playbackUrlTtlSeconds: 21600,
};

function makeVideo(overrides: Partial<Video> = {}): Video {
  return Object.assign(new Video(), {
    id: 'video-1',
    public_id: PUBLIC_ID,
    channel_id: CHANNEL_ID,
    status: VideoStatus.DRAFT,
    storage_key: 'videos/video-1/original',
    upload_id: 'upload-1',
    size_bytes: String(PART_SIZE + 1024),
    part_size_bytes: PART_SIZE,
    part_count: 2,
    title: 'clip',
    original_filename: 'Férias 2026.mp4',
    mime_type: 'video/mp4',
    duration_seconds: null,
    width: null,
    height: null,
    container_format: null,
    video_codec: null,
    audio_codec: null,
    failure_reason: null,
    thumbnail_key: null,
    created_at: new Date('2026-12-17T10:00:00Z'),
    updated_at: new Date('2026-12-17T10:00:05Z'),
    ...overrides,
  });
}

function makeCollision(column = 'public_id'): QueryFailedError {
  return Object.assign(new QueryFailedError('INSERT', [], new Error()), {
    code: '23505',
    detail: `Key (${column})=(x) already exists.`,
  });
}

const part = (partNumber: number, sizeBytes: number): StoredPart => ({
  partNumber,
  sizeBytes,
  etag: `"etag-${partNumber}"`,
});

describe('VideosService', () => {
  let service: VideosService;
  const videoRepository = {
    create: jest.fn((fields: Partial<Video>) => fields as Video),
    save: jest.fn<Promise<Video>, [Video]>(),
    findOne: jest.fn(),
    delete: jest.fn(),
    createQueryBuilder: jest.fn(),
  };
  const channelRepository = { findOne: jest.fn() };
  const storage = {
    createMultipartUpload: jest.fn(),
    presignUploadPart: jest.fn(),
    listParts: jest.fn(),
    completeMultipartUpload: jest.fn(),
    abortMultipartUpload: jest.fn(),
    presignGetObject: jest.fn(),
  };
  const queue = { add: jest.fn() };
  const updateExecute = jest.fn();

  beforeEach(async () => {
    jest.resetAllMocks();
    videoRepository.create.mockImplementation(
      (fields: Partial<Video>) => fields as Video,
    );
    videoRepository.save.mockImplementation((v: Video) =>
      Promise.resolve({ ...v, status: VideoStatus.DRAFT }),
    );
    videoRepository.createQueryBuilder.mockReturnValue({
      update: () => ({
        set: () => ({ where: () => ({ execute: updateExecute }) }),
      }),
    });
    updateExecute.mockResolvedValue({ affected: 1 });
    channelRepository.findOne.mockResolvedValue({ id: CHANNEL_ID });
    storage.createMultipartUpload.mockResolvedValue('upload-1');

    const moduleRef = await Test.createTestingModule({
      providers: [
        VideosService,
        { provide: getRepositoryToken(Video), useValue: videoRepository },
        { provide: getRepositoryToken(Channel), useValue: channelRepository },
        { provide: StorageService, useValue: storage },
        { provide: getQueueToken(VIDEO_PROCESSING_QUEUE), useValue: queue },
        { provide: storageConfig.KEY, useValue: config },
      ],
    }).compile();
    service = moduleRef.get(VideosService);
  });

  describe('initiateUpload', () => {
    const dto = { filename: 'a.mp4', mime_type: 'video/mp4', size_bytes: 1 };

    it('should reject a mime_type outside video/* with UNSUPPORTED_MEDIA_TYPE', async () => {
      await expect(
        service.initiateUpload(USER_ID, {
          ...dto,
          mime_type: 'application/pdf',
        }),
      ).rejects.toBeInstanceOf(UnsupportedMediaTypeException);
      expect(storage.createMultipartUpload).not.toHaveBeenCalled();
    });

    it('should reject a size above UPLOAD_MAX_BYTES with UPLOAD_TOO_LARGE', async () => {
      await expect(
        service.initiateUpload(USER_ID, { ...dto, size_bytes: 10737418241 }),
      ).rejects.toBeInstanceOf(UploadTooLargeException);
      expect(storage.createMultipartUpload).not.toHaveBeenCalled();
    });

    it.each([
      [1, 1],
      [PART_SIZE, 1],
      [PART_SIZE + 1, 2],
      [20000000, 2],
      [10737418240, 640],
    ])(
      'should compute part_count for %d bytes as %d',
      async (size, expected) => {
        const result = await service.initiateUpload(USER_ID, {
          ...dto,
          size_bytes: size,
        });
        expect(result.part_count).toBe(expected);
        expect(result.part_size_bytes).toBe(PART_SIZE);
        expect(result.url_ttl_seconds).toBe(3600);
      },
    );

    it('should store the draft under videos/{id}/original with the title from the filename', async () => {
      await service.initiateUpload(USER_ID, {
        ...dto,
        filename: 'my.trip.mp4',
      });
      const saved = videoRepository.save.mock.calls[0][0];
      expect(saved.title).toBe('my.trip');
      expect(saved.channel_id).toBe(CHANNEL_ID);
      expect(saved.upload_id).toBe('upload-1');
      expect(saved.storage_key).toBe(`videos/${saved.id}/original`);
      expect(storage.createMultipartUpload).toHaveBeenCalledWith(
        saved.storage_key,
        'video/mp4',
      );
    });

    it('should retry with a new public_id on a public_id collision', async () => {
      videoRepository.save
        .mockRejectedValueOnce(makeCollision())
        .mockImplementationOnce((v: Video) =>
          Promise.resolve({ ...v, status: VideoStatus.DRAFT }),
        );

      const result = await service.initiateUpload(USER_ID, dto);

      expect(videoRepository.save).toHaveBeenCalledTimes(2);
      const [first, second] = videoRepository.save.mock.calls.map(
        (c) => c[0].public_id,
      );
      expect(first).not.toBe(second);
      expect(result.public_id).toBe(second);
    });

    it('should give up after 5 collisions and aborts the multipart upload', async () => {
      videoRepository.save.mockRejectedValue(makeCollision());

      await expect(service.initiateUpload(USER_ID, dto)).rejects.toBeInstanceOf(
        QueryFailedError,
      );
      expect(videoRepository.save).toHaveBeenCalledTimes(5);
      expect(storage.abortMultipartUpload).toHaveBeenCalledTimes(1);
    });

    it('should do not retry a unique violation on another column', async () => {
      videoRepository.save.mockRejectedValue(makeCollision('id'));

      await expect(service.initiateUpload(USER_ID, dto)).rejects.toBeInstanceOf(
        QueryFailedError,
      );
      expect(videoRepository.save).toHaveBeenCalledTimes(1);
    });
  });

  describe('owner-scoped lookup', () => {
    it('should return VIDEO_NOT_FOUND for a malformed publicId without querying', async () => {
      await expect(
        service.listUploadedParts(USER_ID, 'abc'),
      ).rejects.toBeInstanceOf(VideoNotFoundException);
      expect(videoRepository.findOne).not.toHaveBeenCalled();
    });

    it('should scope the query to the caller’s channel and maps no row to VIDEO_NOT_FOUND', async () => {
      videoRepository.findOne.mockResolvedValue(null);

      await expect(
        service.listUploadedParts(USER_ID, PUBLIC_ID),
      ).rejects.toBeInstanceOf(VideoNotFoundException);
      expect(videoRepository.findOne).toHaveBeenCalledWith({
        where: { public_id: PUBLIC_ID, channel_id: CHANNEL_ID },
      });
    });

    it.each([VideoStatus.PROCESSING, VideoStatus.READY, VideoStatus.FAILED])(
      'should reject upload operations on a %s video with INVALID_VIDEO_STATUS',
      async (status) => {
        videoRepository.findOne.mockResolvedValue(makeVideo({ status }));

        await expect(
          service.signUploadParts(USER_ID, PUBLIC_ID, [1]),
        ).rejects.toBeInstanceOf(InvalidVideoStatusException);
        await expect(
          service.listUploadedParts(USER_ID, PUBLIC_ID),
        ).rejects.toBeInstanceOf(InvalidVideoStatusException);
        await expect(
          service.completeUpload(USER_ID, PUBLIC_ID),
        ).rejects.toBeInstanceOf(InvalidVideoStatusException);
        await expect(
          service.abortUpload(USER_ID, PUBLIC_ID),
        ).rejects.toBeInstanceOf(InvalidVideoStatusException);
      },
    );
  });

  describe('signUploadParts', () => {
    beforeEach(() => {
      videoRepository.findOne.mockResolvedValue(makeVideo());
      storage.presignUploadPart.mockImplementation(
        (_k: string, _u: string, n: number) => Promise.resolve(`url-${n}`),
      );
    });

    it('should reject a part number above part_count with INVALID_PART_NUMBER', async () => {
      await expect(
        service.signUploadParts(USER_ID, PUBLIC_ID, [1, 3]),
      ).rejects.toBeInstanceOf(InvalidPartNumberException);
      expect(storage.presignUploadPart).not.toHaveBeenCalled();
    });

    it('should return the URLs in the requested order with the configured TTL', async () => {
      const before = Date.now();
      const result = await service.signUploadParts(USER_ID, PUBLIC_ID, [2, 1]);

      expect(result.urls).toEqual([
        { part_number: 2, url: 'url-2' },
        { part_number: 1, url: 'url-1' },
      ]);
      expect(storage.presignUploadPart).toHaveBeenCalledWith(
        'videos/video-1/original',
        'upload-1',
        2,
        3600,
      );
      const expiresAt = Date.parse(result.expires_at);
      expect(expiresAt).toBeGreaterThanOrEqual(before + 3600 * 1000 - 1000);
    });
  });

  describe('completeUpload', () => {
    beforeEach(() => {
      videoRepository.findOne.mockResolvedValue(makeVideo());
    });

    it('should reject with UPLOAD_INCOMPLETE when a part is missing', async () => {
      storage.listParts.mockResolvedValue([part(1, PART_SIZE)]);

      await expect(
        service.completeUpload(USER_ID, PUBLIC_ID),
      ).rejects.toBeInstanceOf(UploadIncompleteException);
      expect(storage.completeMultipartUpload).not.toHaveBeenCalled();
      expect(updateExecute).not.toHaveBeenCalled();
      expect(queue.add).not.toHaveBeenCalled();
    });

    it('should reject with UPLOAD_INCOMPLETE when the summed size differs from size_bytes', async () => {
      storage.listParts.mockResolvedValue([part(1, PART_SIZE), part(2, 1000)]);

      await expect(
        service.completeUpload(USER_ID, PUBLIC_ID),
      ).rejects.toBeInstanceOf(UploadIncompleteException);
      expect(queue.add).not.toHaveBeenCalled();
    });

    it('should complete from the server-side part list and enqueues process-video', async () => {
      storage.listParts.mockResolvedValue([part(1, PART_SIZE), part(2, 1024)]);

      const result = await service.completeUpload(USER_ID, PUBLIC_ID);

      expect(result).toEqual({
        public_id: PUBLIC_ID,
        status: VideoStatus.PROCESSING,
      });
      expect(storage.completeMultipartUpload).toHaveBeenCalledWith(
        'videos/video-1/original',
        'upload-1',
        [
          { partNumber: 1, etag: '"etag-1"' },
          { partNumber: 2, etag: '"etag-2"' },
        ],
      );
      expect(queue.add).toHaveBeenCalledWith(
        'process-video',
        { videoId: 'video-1' },
        {
          jobId: 'process-video-1',
          attempts: 3,
          backoff: { type: 'exponential', delay: 30000 },
        },
      );
    });

    it('should do not enqueue when the guarded draft → processing update matches no row', async () => {
      storage.listParts.mockResolvedValue([part(1, PART_SIZE), part(2, 1024)]);
      updateExecute.mockResolvedValue({ affected: 0 });

      await expect(
        service.completeUpload(USER_ID, PUBLIC_ID),
      ).rejects.toBeInstanceOf(InvalidVideoStatusException);
      expect(queue.add).not.toHaveBeenCalled();
    });
  });

  describe('abortUpload', () => {
    it('should abort the multipart upload, then deletes the draft row', async () => {
      videoRepository.findOne.mockResolvedValue(makeVideo());

      await service.abortUpload(USER_ID, PUBLIC_ID);

      expect(storage.abortMultipartUpload).toHaveBeenCalledWith(
        'videos/video-1/original',
        'upload-1',
      );
      expect(videoRepository.delete).toHaveBeenCalledWith({
        id: 'video-1',
        status: VideoStatus.DRAFT,
      });
    });
  });

  describe('read', () => {
    const NOT_READY = [
      VideoStatus.DRAFT,
      VideoStatus.PROCESSING,
      VideoStatus.FAILED,
    ];

    describe.each([
      [
        'getPlaybackUrl',
        (s: VideosService) => s.getPlaybackUrl(USER_ID, PUBLIC_ID),
      ],
      [
        'getDownloadUrl',
        (s: VideosService) => s.getDownloadUrl(USER_ID, PUBLIC_ID),
      ],
    ] as const)('%s', (_name, call) => {
      it.each(NOT_READY)(
        'should reject a %s video with VIDEO_NOT_READY and sign nothing',
        async (status) => {
          videoRepository.findOne.mockResolvedValue(makeVideo({ status }));

          await expect(call(service)).rejects.toBeInstanceOf(
            VideoNotReadyException,
          );
          expect(storage.presignGetObject).not.toHaveBeenCalled();
        },
      );

      it('should reject an unknown video with VIDEO_NOT_FOUND', async () => {
        videoRepository.findOne.mockResolvedValue(null);

        await expect(call(service)).rejects.toBeInstanceOf(
          VideoNotFoundException,
        );
      });
    });

    it('should sign a public playback URL with the playback TTL and no disposition', async () => {
      videoRepository.findOne.mockResolvedValue(
        makeVideo({ status: VideoStatus.READY }),
      );
      storage.presignGetObject.mockResolvedValue('https://signed/original');
      const before = Date.now();

      const result = await service.getPlaybackUrl(USER_ID, PUBLIC_ID);

      expect(storage.presignGetObject).toHaveBeenCalledWith(
        'videos/video-1/original',
        21600,
        { audience: 'public', contentDisposition: undefined },
      );
      expect(result.url).toBe('https://signed/original');
      const expiresAt = Date.parse(result.expires_at);
      expect(expiresAt).toBeGreaterThanOrEqual(before + 21600 * 1000);
      expect(expiresAt).toBeLessThanOrEqual(Date.now() + 21600 * 1000);
    });

    it('should sign the download URL with an attachment disposition for the original name', async () => {
      videoRepository.findOne.mockResolvedValue(
        makeVideo({ status: VideoStatus.READY }),
      );
      storage.presignGetObject.mockResolvedValue('https://signed/download');

      await service.getDownloadUrl(USER_ID, PUBLIC_ID);

      expect(storage.presignGetObject).toHaveBeenCalledWith(
        'videos/video-1/original',
        21600,
        {
          audience: 'public',
          contentDisposition: `attachment; filename="Ferias 2026.mp4"; filename*=UTF-8''F%C3%A9rias%202026.mp4`,
        },
      );
    });

    it.each(NOT_READY)(
      'should return thumbnail_url null for a %s video even with a thumbnail_key',
      async (status) => {
        videoRepository.findOne.mockResolvedValue(
          makeVideo({ status, thumbnail_key: 'videos/video-1/thumbnail.jpg' }),
        );

        const result = await service.getOwnedVideo(USER_ID, PUBLIC_ID);

        expect(result.thumbnail_url).toBeNull();
        expect(result.status).toBe(status);
        expect(storage.presignGetObject).not.toHaveBeenCalled();
      },
    );

    it('should sign the thumbnail of a ready video and map numeric columns', async () => {
      videoRepository.findOne.mockResolvedValue(
        makeVideo({
          status: VideoStatus.READY,
          thumbnail_key: 'videos/video-1/thumbnail.jpg',
          duration_seconds: '2.000',
          width: 320,
          height: 240,
        }),
      );
      storage.presignGetObject.mockResolvedValue('https://signed/thumb');

      const result = await service.getOwnedVideo(USER_ID, PUBLIC_ID);

      expect(storage.presignGetObject).toHaveBeenCalledWith(
        'videos/video-1/thumbnail.jpg',
        21600,
        { audience: 'public' },
      );
      expect(result).toMatchObject({
        thumbnail_url: 'https://signed/thumb',
        size_bytes: PART_SIZE + 1024,
        duration_seconds: 2,
        width: 320,
        created_at: '2026-12-17T10:00:00.000Z',
      });
    });
  });
});
