# CLAUDE.md

## Environment Startup Verification

**Default behavior:** starting the environment means starting **only infrastructure services** (database, mail, etc.) — **never** start the NestJS application server unless the user explicitly asks to run/serve the project (e.g., "rode o projeto", "suba o servidor", "run the app").

After starting infrastructure, always confirm the containers are up before proceeding:

```bash
docker compose ps   # all services must show status "running"
```

Then verify each infrastructure service is actually ready to accept connections — not just running:

- **PostgreSQL:** `docker compose exec db pg_isready -U streamtube` — expect `accepting connections`
- **Valkey (queue):** `docker compose exec valkey valkey-cli ping` — expect `PONG`
- **MinIO (object storage):** `curl -sf -o /dev/null -w "%{http_code}\n" http://localhost:9000/minio/health/live` — expect `200`
- **video-worker:** `docker compose logs video-worker | grep "video-worker started"` — expect the line `video-worker started (no HTTP server)`

`docker compose up -d` also starts `video-worker`. It is not the API server: it has no HTTP port and only consumes the `video-processing` queue (see "Videos" below). Starting it is part of starting the environment; `npm run test:e2e` needs it.

Only start the NestJS dev server (`npm run start:dev`) when the user **explicitly** asks to run the application — never as part of "start the environment".

## Development Environment

This project runs inside Docker. Always use the container for development:

```bash
# Start containers
docker compose up -d

# Install dependencies (first time only)
docker compose exec nestjs-api npm install

# Run the dev server (watch mode)
docker compose exec nestjs-api npm run start:dev
```

Services:
- `nestjs-api` — NestJS API, port `3000` (the container idles with `tail -f /dev/null` until you run a command in it)
- `video-worker` — video processing consumer: same image and bind mount as `nestjs-api`, runs `npm run start:worker:dev`, no published port
- `db` — PostgreSQL 17, port `5432`, database `streamtube`, user/password `streamtube`
- `mailpit` — SMTP capture, ports `1025` (SMTP) and `8025` (web UI)
- `valkey` — Valkey 9.2.2, BullMQ backend, `--maxmemory-policy noeviction`, not published to the host (reach it as `valkey:6379` from containers)
- `minio` — MinIO (Chainguard image pinned by digest), S3 API on port `9000`, data in the `minio-data` named volume; root credentials come from `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY`

All verification and teardown commands run on the **host machine**:

```bash
# Verify NestJS is running (expect 200 + "Hello World!")
curl http://localhost:3000

# Verify PostgreSQL is ready (runs inside the db container)
docker compose exec db pg_isready -U streamtube

# Check container logs
docker compose logs nestjs-api
docker compose logs video-worker
docker compose logs db

# Tear down the entire environment
docker compose down
```

## Commands

**Strict rule:** every `npm`, `npx`, `node`, `tsc`, and test command runs **inside the container**, never on the host. Running on the host causes env-var divergence (`DB_HOST` resolves to `localhost` instead of the Compose service), uses a different Node version, and produces results that do not reflect what runs in CI/prod.

### Container-only commands (always prefix with `docker compose exec nestjs-api`)

```bash
npm run start:dev                        # Dev server with hot-reload
npm run build                            # Compile to dist/
npm run start:prod                       # Run compiled build
npm run start:worker:dev                 # Video worker in watch mode (what the video-worker service runs; compiles to dist-worker/)
npm run start:worker                     # Run the compiled worker (node dist-worker/worker)

npm test                                 # Unit + integration tests (script runs jest --runInBand)
npm run test:watch                       # Unit tests in watch mode
npm run test:cov                         # Coverage report (NOT in band: append -- --runInBand)
npm run test:e2e                         # End-to-end tests (script runs --runInBand; needs the video-worker service running)
npm run test:integration                 # Only *.integration-spec.ts, in band
npm run openapi:export                   # Regenerate openapi.json

npx tsc --noEmit                         # Type-check (required before declaring a task done)
npm run lint                             # ESLint with auto-fix
npm run format                           # Prettier formatting
```

### Host-only commands (Docker / connectivity probes)

```bash
docker compose ps
docker compose logs nestjs-api
docker compose exec db pg_isready -U streamtube
curl http://localhost:3000
```

### Test execution

Integration and e2e suites share a single test database, so they **must** run in band (one suite at a time). The `test` and `test:e2e` scripts in `package.json` already pass `--runInBand`, so run them as-is, with no extra flags:

```bash
docker compose exec nestjs-api npm test
docker compose exec nestjs-api npm run test:e2e
```

Parallel execution causes FK violations, deadlocks, and cross-suite contamination because suites truncate or seed shared tables concurrently (seen as `duplicate key` / `violates foreign key constraint` errors coming from several Jest worker processes). Keep `--runInBand` in those scripts. Any other Jest invocation that touches integration or e2e suites (e.g. `npm run test:cov`, or `npx jest ...` directly) needs `--runInBand` added by hand.

Queue isolation and the video-worker:

- `npm test` (unit + integration) loads `src/test/setup-queue-env.ts`, which sets `QUEUE_PREFIX=bull-test`. Every queue those suites create lives under `bull-test:*`, so the `video-worker` (default prefix `bull`) never consumes test jobs. Integration suites that need the worker graph compile `WorkerModule` without `init()`, so no in-process BullMQ worker starts.
- `npm run test:e2e` uses the default prefix `bull`, the same queue the `video-worker` consumes. `test/videos-flow.e2e-spec.ts` drives the full upload → processing → streaming flow against the real worker and fails in `beforeAll` with `video-worker não está rodando — docker compose up -d video-worker` when no worker is connected. Run `docker compose up -d video-worker` before the e2e suite.
- Both setups load `src/test/setup-storage-env.ts`, which signs "public" URLs with `S3_ENDPOINT` (`http://minio:9000`) because `localhost:9000` is unreachable from inside the container.

During active development, run only the tests related to the file being changed (`npm test -- path/to/file.spec.ts`). Before declaring a task done, run the full suite — see the global `CLAUDE.md` → "Definition of Done (Technical)".

## Long-running Processes

Commands that never exit (dev server, watch modes) must be run in background in the Bash tool — otherwise the agent blocks indefinitely waiting for the process to return.

This applies to: `start:dev`, `start:prod`, `test:watch`, and any other persistent process.

## Test Type Selection

Choose the suffix by what the test really does, not by where the code under test lives. The suffix is a contract that drives Jest config (`testRegex`, parallelism), CI steps, and reader expectations.

| Suffix                  | Purpose                                                              | DB / external I/O | Location                     |
|-------------------------|----------------------------------------------------------------------|-------------------|------------------------------|
| `*.spec.ts`             | **Unit** — pure logic, all collaborators mocked                      | Forbidden         | Next to the source file      |
| `*.integration-spec.ts` | **Integration** — exercises real DB, real repositories, real modules | Required          | Next to the source file      |
| `*.e2e-spec.ts`         | **End-to-end** — full HTTP cycle via `supertest`                     | Required          | `nestjs-project/test/`       |

A test that constructs a `TypeOrmModule.forRoot`, opens a connection, or hits the `db` service **must** be `*.integration-spec.ts`, never `*.spec.ts`. A test that boots the full Nest application and makes HTTP calls **must** be `*.e2e-spec.ts`.

Conventions for **how to write** each kind of test (mocking patterns, AAA structure, override strategies for global guards, etc.) live in `.claude/rules/nestjs-testing.md` and load when you edit a test file.

## Jest Configuration

These settings are required in `package.json` (jest config) and `test/jest-e2e.json` for the project's tests to work correctly:

- `setupFiles: ["dotenv/config"]` — without this, `.env` is not loaded inside the Jest process. `DB_HOST`, `JWT_SECRET`, etc. fall back to undefined or to the host's `localhost`, breaking container-to-container DNS.
- `testRegex: '.*\\.(spec|integration-spec)\\.ts$'` — covers both unit (`*.spec.ts`) and integration (`*.integration-spec.ts`) suffixes.
- `setupFiles` also loads `src/test/setup-storage-env.ts` in both configs, and `src/test/setup-queue-env.ts` only in `package.json` (unit + integration). In `package.json` the paths are `<rootDir>/test/...` (rootDir `src`); in `test/jest-e2e.json` they are `<rootDir>/../src/test/...` (rootDir `test`). See "Test execution" for what each one does.

Do not add new test-file suffixes; if a new test type is needed, update the regex deliberately.

## Environment File Conventions

`.env` is parsed by both Docker Compose and `dotenv` — values containing shell-special characters (`<`, `>`, `|`, `&`, spaces) **must be quoted** or rewritten:

```dotenv
# Wrong — the unquoted angle brackets are shell redirection syntax and break parsing
MAIL_FROM=StreamTube <noreply@streamtube.local>

# Right — quote the value
MAIL_FROM="StreamTube <noreply@streamtube.local>"
```

Whenever possible, prefer storing only the bare address in `.env` and composing display names in code (e.g., in `mail.config.ts`) so the file stays shell-safe.

## Build Assets

`tsc` (and therefore `nest build`) only emits compiled `.ts` files to `dist/`. Any non-TypeScript runtime asset — Handlebars templates (`.hbs`), JSON fixtures, static config files, etc. — must be declared in `nest-cli.json` under `compilerOptions.assets` (with `watchAssets: true` for dev). Without that, the file exists in `src/` but is missing in `dist/` and runtime fails only after build.

## Videos (upload, processing, playback)

### Modules

| Module | Path | Role |
|---|---|---|
| `VideosModule` | `src/videos/` | `/videos` endpoints, `Video` entity, multipart upload lifecycle, owner reads and presigned playback/download URLs; enqueues `process-video` |
| `StorageModule` | `src/storage/` | `StorageService` over two S3 clients: internal (I/O) and public (URL signing only); creates the bucket on init outside `NODE_ENV=production` |
| `QueueModule` | `src/queue/` | `BullModule.forRootAsync` (Valkey connection + `QUEUE_PREFIX`) and the `video-processing` queue |
| `MediaModule` | `src/media/` | `MediaProbeService` (ffprobe metadata, ffmpeg JPEG thumbnail) and the format allowlist in `media-allowlist.ts` |
| `WorkerModule` | `src/worker/` | The `video-worker` application context: `VideoProcessor`, `VideosSweepService`, `SweepScheduler`. Not imported by `AppModule` |

`AppModule` and `WorkerModule` share `src/config/config-module.options.ts` and `src/database/typeorm-options.factory.ts`.

### Endpoints (all owner only, JWT required)

| Method | Path | Success | Notes |
|---|---|---|---|
| POST | `/videos` | 201 | Creates a `draft` and opens the S3 multipart upload |
| POST | `/videos/:publicId/upload/part-urls` | 200 | Presigned `UploadPart` URLs (1–100 part numbers per call) |
| GET | `/videos/:publicId/upload/parts` | 200 | Parts already stored (for resume) |
| POST | `/videos/:publicId/upload/complete` | 202 | `draft → processing`, enqueues `process-video` |
| DELETE | `/videos/:publicId/upload` | 204 | Aborts the multipart upload and deletes the draft |
| GET | `/videos/:publicId` | 200 | Status, metadata, `failure_reason`; `thumbnail_url` only when `ready` |
| GET | `/videos/:publicId/playback-url` | 200 | Presigned GET for HTTP Range / `206` playback; `409 VIDEO_NOT_READY` unless `ready` |
| GET | `/videos/:publicId/download-url` | 200 | Same, with signed `Content-Disposition: attachment` (RFC 6266); `409` unless `ready` |

A video of another user returns the same `404 VIDEO_NOT_FOUND` as an unknown id. Video bytes never pass through the API: the client PUTs parts and GETs media straight from storage.

Status cycle (single `status` column): `draft → processing → ready | failed`. `failure_reason` is set on `failed` (`UNREADABLE_MEDIA`, `UNSUPPORTED_CONTAINER`, `NO_VIDEO_STREAM`, `UNSUPPORTED_VIDEO_CODEC`, `UNSUPPORTED_AUDIO_CODEC`, `PROCESSING_FAILED`). Accepted media: MP4 or WebM with video `h264`/`vp8`/`vp9`/`av1` and audio `aac`/`mp3`/`opus`/`vorbis` (WebM: VP8/VP9/AV1 + Opus/Vorbis only); see `src/media/media-allowlist.ts`.

### Queue and worker

- Queue `video-processing` on Valkey, keys under `QUEUE_PREFIX` (default `bull`).
- `process-video` — job id `process-{videoId}` (dedupe), `attempts: 3`, exponential backoff from 30 s. Probe → allowlist → thumbnail (`videos/{id}/thumbnail.jpg`) → `ready`. Unreadable or rejected input fails at once (`UnrecoverableError`); other errors retry and only the last attempt writes `PROCESSING_FAILED`. Every status write is guarded by `WHERE status = 'processing'`.
- `sweep-abandoned-uploads` — job scheduler registered on worker boot (`every: 3600000`, first run right at boot). Deletes `draft` videos older than 24 h (aborting their multipart upload) and re-enqueues `processing` videos with no live job.
- The worker entrypoint is `src/worker.ts` (`NestFactory.createApplicationContext(WorkerModule)`); `tsconfig.worker.json` compiles it to `dist-worker/`, so it never clobbers the API's `dist/`.
- Completed and failed jobs are kept in Valkey (BullMQ default retention).

### Storage

- Keys: `videos/{videoId}/original` (uploaded file) and `videos/{videoId}/thumbnail.jpg`.
- `S3_ENDPOINT` is the internal endpoint (`http://minio:9000`) used for every S3 call the API and worker make, and for the URLs ffprobe/ffmpeg read inside the worker.
- `S3_PUBLIC_ENDPOINT` is the endpoint the browser sees (`http://localhost:9000` in development). It is used only to sign URLs handed to clients; no request is sent to it from the containers. Falls back to `S3_ENDPOINT` when unset.

### Environment keys

| Key | In `.env.example` | Default (Joi) | Purpose |
|---|---|---|---|
| `S3_ENDPOINT` | yes | — | Internal S3 endpoint (`http://minio:9000`) |
| `S3_PUBLIC_ENDPOINT` | yes | `S3_ENDPOINT` | Browser-facing endpoint, signing only |
| `S3_REGION` | yes | `us-east-1` | S3 region |
| `S3_ACCESS_KEY_ID` | yes | required | S3 access key (also the MinIO root user) |
| `S3_SECRET_ACCESS_KEY` | yes | required | S3 secret (also the MinIO root password) |
| `S3_FORCE_PATH_STYLE` | yes | `false` | `true` for MinIO |
| `S3_BUCKET` | yes | required | Bucket for originals and thumbnails |
| `REDIS_HOST` | yes | `valkey` | Valkey host (Compose service name) |
| `REDIS_PORT` | yes | `6379` | Valkey port |
| `UPLOAD_MAX_BYTES` | no | `10737418240` (10 GiB) | Largest accepted upload |
| `UPLOAD_PART_SIZE_BYTES` | no | `16777216` (16 MiB, min 5 MiB) | Multipart part size |
| `UPLOAD_URL_TTL_SECONDS` | no | `3600` | Part URL lifetime |
| `PLAYBACK_URL_TTL_SECONDS` | no | `21600` | Playback, download and thumbnail URL lifetime |
| `QUEUE_PREFIX` | no | `bull` | BullMQ key prefix (`npm test` forces `bull-test`) |

### Tooling versions (as installed)

`@nestjs/bullmq` 11.0.5, `bullmq` 6.7.15, `ioredis` 5.11.1, `@aws-sdk/client-s3` and `@aws-sdk/s3-request-presigner` 3.1193.0; ffmpeg/ffprobe 5.1.9 from Debian 12 in `Dockerfile.dev` (`node:25.6.0-slim` + `apt install ffmpeg`). `@nestjs/bullmq` 12.x is ESM-only and does not load under the project's CommonJS Jest/ts-jest setup, so stay on 11.x until the test toolchain changes.

### Known limitations

- The inherited global `ThrottlerGuard` (10 requests per minute per route) also applies to `/videos`. A client polling `GET /videos/:publicId` more often than that receives `429`. Tests that poll clear `ThrottlerStorage` between requests (see `test/videos-flow.e2e-spec.ts`).
- The `db` service has no named volume: `docker compose down` discards the database (run `npm run migration:run` again afterwards). MinIO data persists in `minio-data`.

## Architecture

NestJS with standard module structure. Source lives in `src/`, compiled output in `dist/`.

- Each domain feature gets its own module (e.g., `UsersModule`, `VideosModule`) registered in `AppModule`
- Controllers handle HTTP routing; Services hold business logic; both are scoped to their module

## Code Conventions

- **TypeScript:** `nodenext` module resolution, `ES2023` target, `strictNullChecks` on, `noImplicitAny` off
- **Decorators:** `emitDecoratorMetadata` + `experimentalDecorators` enabled — required for NestJS DI
- **Prettier:** single quotes, trailing commas everywhere
- **ESLint:** `no-explicit-any` allowed; `no-floating-promises` and `no-unsafe-argument` are warnings

## REST Conventions

This is a RESTful API. All endpoints must follow standard REST conventions — correct HTTP methods, proper status codes, plural resource nouns, and consistent URL structure. Details are enforced via rules on controller files.
