import { DataSource, QueryFailedError, Repository } from 'typeorm';
import { RefreshToken } from '../../auth/entities/refresh-token.entity';
import { VerificationToken } from '../../auth/entities/verification-token.entity';
import { Channel } from '../../channels/entities/channel.entity';
import {
  cleanAllTables,
  createTestDataSource,
} from '../../test/create-test-data-source';
import { User } from '../../users/entities/user.entity';
import { generatePublicId } from '../public-id.util';
import { Video, VideoStatus } from './video.entity';

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];

describe('Video entity (integration)', () => {
  let dataSource: DataSource;
  let userRepository: Repository<User>;
  let channelRepository: Repository<Channel>;
  let videoRepository: Repository<Video>;

  beforeAll(async () => {
    dataSource = createTestDataSource(ALL_ENTITIES);
    await dataSource.initialize();
    userRepository = dataSource.getRepository(User);
    channelRepository = dataSource.getRepository(Channel);
    videoRepository = dataSource.getRepository(Video);
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
  });

  let counter = 0;
  async function createChannel(): Promise<Channel> {
    const n = ++counter;
    const user = await userRepository.save(
      userRepository.create({
        email: `video_user_${n}@example.com`,
        password: 'hashed',
      }),
    );
    return channelRepository.save(
      channelRepository.create({
        name: `Channel ${n}`,
        nickname: `video-chan-${n}`,
        user_id: user.id,
      }),
    );
  }

  function buildVideo(channelId: string, overrides: Partial<Video> = {}) {
    return videoRepository.create({
      public_id: generatePublicId(),
      channel_id: channelId,
      title: 'a',
      original_filename: 'a.mp4',
      mime_type: 'video/mp4',
      size_bytes: '20000000',
      storage_key: 'videos/placeholder/original',
      upload_id: 'upload-id',
      part_size_bytes: 16777216,
      part_count: 2,
      ...overrides,
    });
  }

  it('should default status to draft when not provided', async () => {
    const channel = await createChannel();
    const saved = await videoRepository.save(buildVideo(channel.id));

    const found = await videoRepository.findOneByOrFail({ id: saved.id });
    expect(found.status).toBe(VideoStatus.DRAFT);
    expect(found.created_at).toBeInstanceOf(Date);
    expect(found.thumbnail_key).toBeNull();
    expect(found.failure_reason).toBeNull();
  });

  it('should enforce a unique public_id', async () => {
    const channel = await createChannel();
    await videoRepository.save(
      buildVideo(channel.id, { public_id: 'AAAAAAAAAAA' }),
    );

    await expect(
      videoRepository.save(
        buildVideo(channel.id, { public_id: 'AAAAAAAAAAA' }),
      ),
    ).rejects.toThrow(QueryFailedError);
  });

  it('should reject a status outside the videos_status_enum values', async () => {
    const channel = await createChannel();
    const saved = await videoRepository.save(buildVideo(channel.id));

    await expect(
      dataSource.query(
        `UPDATE "videos" SET "status" = 'published' WHERE "id" = $1`,
        [saved.id],
      ),
    ).rejects.toThrow(/invalid input value for enum videos_status_enum/);
  });

  it('should delete a channel’s videos when the channel is deleted (ON DELETE CASCADE)', async () => {
    const channel = await createChannel();
    const other = await createChannel();
    await videoRepository.save(buildVideo(channel.id));
    await videoRepository.save(buildVideo(channel.id));
    const kept = await videoRepository.save(buildVideo(other.id));

    await channelRepository.delete({ id: channel.id });

    expect(await videoRepository.countBy({ channel_id: channel.id })).toBe(0);
    expect(await videoRepository.findOneBy({ id: kept.id })).not.toBeNull();
  });

  it('should preserve size_bytes above 2^31 (10 GiB) as an exact string', async () => {
    const channel = await createChannel();
    const saved = await videoRepository.save(
      buildVideo(channel.id, { size_bytes: '10737418240', part_count: 640 }),
    );

    const found = await videoRepository.findOneByOrFail({ id: saved.id });
    expect(found.size_bytes).toBe('10737418240');
  });
});
