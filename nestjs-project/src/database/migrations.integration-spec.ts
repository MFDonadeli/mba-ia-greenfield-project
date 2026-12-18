import { DataSource } from 'typeorm';
import { User } from '../users/entities/user.entity';
import { Channel } from '../channels/entities/channel.entity';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { Video } from '../videos/entities/video.entity';
import { CreateUsersAndChannels1775687773260 } from './migrations/1775687773260-CreateUsersAndChannels';
import { CreateAuthTokens1777579850478 } from './migrations/1777579850478-CreateAuthTokens';
import { CreateVideos1797553340558 } from './migrations/1797553340558-CreateVideos';
import { createTestDataSource } from '../test/create-test-data-source';

const MANAGED_TABLES = [
  'users',
  'channels',
  'refresh_tokens',
  'verification_tokens',
  'videos',
];

describe('Database migrations (integration)', () => {
  let dataSource: DataSource;

  beforeAll(async () => {
    dataSource = createTestDataSource(
      [User, Channel, RefreshToken, VerificationToken, Video],
      {
        synchronize: false,
        migrations: [
          CreateUsersAndChannels1775687773260,
          CreateAuthTokens1777579850478,
          CreateVideos1797553340558,
        ],
      },
    );

    await dataSource.initialize();

    // Other suites build the schema with `synchronize: true`, which also creates
    // enum types (`<table>_<column>_enum`). Dropping a table does not drop its
    // enum type, so leftovers make `CREATE TYPE` in the migrations fail.
    const enumTypes = await dataSource.query<{ typname: string }[]>(
      `SELECT t.typname FROM pg_type t
       JOIN pg_namespace n ON n.oid = t.typnamespace
       WHERE n.nspname = 'public'
         AND t.typtype = 'e'
         AND t.typname LIKE ANY($1::text[])`,
      [MANAGED_TABLES.map((table) => `${table}\\_%\\_enum`)],
    );

    // Run sequentially: a single pg client must not receive concurrent queries.
    for (const table of [...MANAGED_TABLES, 'migrations']) {
      await dataSource.query(`DROP TABLE IF EXISTS "${table}" CASCADE`);
    }
    for (const { typname } of enumTypes) {
      await dataSource.query(
        `DROP TYPE IF EXISTS "public"."${typname}" CASCADE`,
      );
    }
  });

  afterAll(async () => {
    try {
      // The revert tests undo the last two migrations, leaving tables missing.
      // Re-apply so the shared DB is fully migrated when subsequent suites run.
      await dataSource.runMigrations();
    } finally {
      // Always release the pool, otherwise a failure above leaves Jest hanging.
      await dataSource.destroy();
    }
  });

  it('should apply all migrations and create all five tables', async () => {
    const ranMigrations = await dataSource.runMigrations();

    expect(ranMigrations).toHaveLength(3);

    const result = await dataSource.query<{ table_name: string }[]>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name = ANY($1::text[])
       ORDER BY table_name`,
      [MANAGED_TABLES],
    );
    const tableNames = result.map((r) => r.table_name);
    expect(tableNames).toEqual([
      'channels',
      'refresh_tokens',
      'users',
      'verification_tokens',
      'videos',
    ]);
  });

  it('should create the videos_status_enum type and the videos indexes', async () => {
    const enumValues = await dataSource.query<{ enumlabel: string }[]>(
      `SELECT e.enumlabel FROM pg_enum e
       JOIN pg_type t ON t.oid = e.enumtypid
       WHERE t.typname = 'videos_status_enum'
       ORDER BY e.enumsortorder`,
    );
    expect(enumValues.map((r) => r.enumlabel)).toEqual([
      'draft',
      'processing',
      'ready',
      'failed',
    ]);

    const indexes = await dataSource.query<{ indexdef: string }[]>(
      `SELECT indexdef FROM pg_indexes
       WHERE schemaname = 'public' AND tablename = 'videos'`,
    );
    const defs = indexes.map((r) => r.indexdef);
    expect(defs).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/UNIQUE INDEX .* \(public_id\)/),
        expect.stringMatching(/INDEX .* \(channel_id\)/),
        expect.stringMatching(/INDEX .* \(status, created_at\)/),
      ]),
    );
  });

  it('should revert CreateVideos and remove the videos table and its enum type', async () => {
    await dataSource.undoLastMigration();

    const tables = await dataSource.query<{ table_name: string }[]>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name = 'videos'`,
    );
    expect(tables).toHaveLength(0);

    const types = await dataSource.query<{ typname: string }[]>(
      `SELECT typname FROM pg_type WHERE typname = 'videos_status_enum'`,
    );
    expect(types).toHaveLength(0);
  });

  it('should revert CreateAuthTokens and remove token tables', async () => {
    await dataSource.undoLastMigration();

    const result = await dataSource.query<{ table_name: string }[]>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name = ANY($1::text[])`,
      [['refresh_tokens', 'verification_tokens']],
    );
    expect(result).toHaveLength(0);
  });
});
