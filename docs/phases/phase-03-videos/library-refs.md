---
libs:
  "bullmq":
    version: "6.7.15"
    context7_id: "/taskforcesh/bullmq"
    fetched_at: "2026-12-17T17:37:54-05:00"
  "@nestjs/bullmq":
    version: "11.0.5"
    context7_id: "/nestjs/bull"
    fetched_at: "2026-12-17T17:37:54-05:00"
  "ioredis":
    version: "5.11.1"
    context7_id: "/redis/ioredis"
    fetched_at: "2026-12-17T23:03:57-05:00"
  "@aws-sdk/client-s3":
    version: "3.1193.0"
    context7_id: "/aws/aws-sdk-js-v3"
    fetched_at: "2026-12-17T17:37:54-05:00"
  "@aws-sdk/s3-request-presigner":
    version: "3.1193.0"
    context7_id: "/aws/aws-sdk-js-v3"
    fetched_at: "2026-12-17T17:37:54-05:00"
sources_mtime:
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-17T23:03:39-05:00"
---

# Library References

Versions are pinned exactly in `nestjs-project/package.json`. They were the npm `latest` tags on the fetch date, except `@nestjs/bullmq` and `ioredis` (see TD-01 Revisions, 2026-12-17). Compatibility with the project:

- `@nestjs/bullmq@11.0.5` (not `latest` 12.0.2): peers `bullmq` ^6 and `@nestjs/common`/`@nestjs/core` ^11. 12.x is ESM-only and does not load under the project's CommonJS Jest/ts-jest setup.
- `bullmq@6.7.15`: `engines.node >=14.18.0`. `ioredis` is an optional peer (`>=5.0.0`).
- `ioredis@5.11.1`: installed as the Redis client. `ioredis` 6.x conflicts with the `ioredis` peer `^5.0.4` of `typeorm` 0.3.28 (npm ERESOLVE); 5.11.1 satisfies both. The queue connection is still a plain `{ host, port }` object (`src/config/queue.config.ts`).
- `@aws-sdk/client-s3@3.1193.0` and `@aws-sdk/s3-request-presigner@3.1193.0`: `engines.node >=20.0.0`. The image is `node:25.6.0-slim`. Pin **both to the same exact version** (TD-14).

### bullmq

Used by: TD-01 (queue on Valkey), TD-11 (retry, `UnrecoverableError`, sweep), TD-12 (test isolation).

- **Retries:** `queue.add(name, data, { attempts: 3, backoff: { type: 'exponential', delay: 30_000 } })`. With no `attempts`, failed jobs are not retried. With no `backoff`, retries are immediate.
- **Stop retrying:** `throw new UnrecoverableError('reason')` (import from `bullmq`) inside the processor moves the job to failed right away, whatever `attempts` says. Use it for the TD-13 allowlist rejection and for unparseable inputs (TD-11).
- **Idempotent enqueue:** with a custom `jobId`, adding a job whose id already exists does nothing. The docs say custom ids must not be integers or contain `:`. The source only rejects `0` and the `0:` prefix, but follow the docs: `process-{videoId}` (TD-11) already complies.
- **Periodic sweep:** `queue.upsertJobScheduler('sweep-abandoned', { every: 3_600_000 }, { name: 'sweep', data: {}, opts: {} })`. This is idempotent by scheduler id, so it is safe to call on every boot.
- **Stalled jobs:** the worker holds a lock on each job (`lockDuration` 30 s by default, renewed at half that). Every `stalledInterval` (30 s), jobs whose lock expired go back to wait, or fail after `maxStalledCount` stalls (default 1). This covers a worker crash (TD-11).
- **Connection:** for workers, `maxRetriesPerRequest` must be `null`. BullMQ forces it on blocking connections and warns if overridden. Its default retry strategy is exponential (1 s–20 s). Valkey must run with `maxmemory-policy noeviction` (TD-01 Note).
- **Test isolation:** the `prefix` queue option namespaces keys, which lets integration tests use a reserved prefix (TD-12 Note).
- **Raw client (BullMQ 6):** `Queue.client` no longer exists. The raw Redis client lives on the backend: `await queue.getBackend().client` (a `Promise<RedisClient>`, from the Redis-backed `RedisQueueBackend`).

### @nestjs/bullmq

Used by: TD-01, TD-07 (API enqueues, `video-worker` consumes).

- **Root config:** `BullModule.forRootAsync({ inject: [ConfigService], useFactory: (config) => ({ connection: config.get('queue.connection') }) })`. This fits the project's `registerAs` namespaced config with `REDIS_HOST`/`REDIS_PORT` (TD-04).
- **Queue registration:** `BullModule.registerQueue({ name: 'video-processing', defaultJobOptions: { attempts: 3, backoff: {...} } })`. The DI token is `BullQueue_{name}`. `RegisterQueueOptions` also takes `prefix`, `connection` and `forceDisconnectOnShutdown`.
- **Producer:** `constructor(@InjectQueue('video-processing') private readonly queue: Queue) {}`.
- **Consumer:** `@Processor('video-processing', { concurrency })` on a class extending `WorkerHost` and implementing `async process(job: Job): Promise<unknown>`. A missing `process` throws `InvalidProcessorClassError` at registration. `this.worker` is only available from `onApplicationBootstrap` on, not in the constructor.
- **Events:** `@OnWorkerEvent('failed') onFailed(job, err)` and `@OnWorkerEvent('completed')`. They are bound to the Worker and skipped on request-scoped processors.
- **Shutdown:** the module attaches `onApplicationShutdown`, which closes the workers and then the queue. Enable `app.enableShutdownHooks()` in the worker entrypoint (TD-07), and call `app.close()` in e2e `afterAll`.
- **Topology (TD-07/TD-12):** only the `video-worker` app context imports the module that declares the `@Processor`. The API registers the queue as producer only, so the API and the worker never consume the same queue.

### @aws-sdk/client-s3

Used by: TD-02 (multipart), TD-04 (two clients), TD-05 (bucket bootstrap), TD-08/TD-10 (GetObject), TD-14.

- **Client:** `new S3Client({ endpoint, region, forcePathStyle: true, credentials: { accessKeyId, secretAccessKey }, requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED' })`. Both checksum options default to `WHEN_SUPPORTED`, and `WHEN_REQUIRED` is the TD-14 Note (issue #6810). Build two instances (TD-04): an internal one (`S3_ENDPOINT`, e.g. `http://minio:9000`) for I/O, and a public one (`S3_PUBLIC_ENDPOINT`) used only for presigning.
- **Multipart commands:**
  - `CreateMultipartUploadCommand({ Bucket, Key, ContentType })` returns `UploadId`.
  - `UploadPartCommand({ Bucket, Key, UploadId, PartNumber })` is presigned, never sent by the API.
  - `ListPartsCommand({ Bucket, Key, UploadId, PartNumberMarker?, MaxParts? })` is paginated via `IsTruncated`/`NextPartNumberMarker`. Use it for resume and to build the completion list (TD-02).
  - `CompleteMultipartUploadCommand({ Bucket, Key, UploadId, MultipartUpload: { Parts: [{ PartNumber, ETag }] } })`. Parts are sorted ascending by `PartNumber` (1–10,000). A bad order gives 400 `InvalidPartOrder`, and an empty list gives 400.
  - `AbortMultipartUploadCommand({ Bucket, Key, UploadId })` is used by the abort endpoint and the TD-11 sweep.
- **ETag and CORS:** a browser reading the `ETag` of a presigned `UploadPart` response needs the bucket CORS rule to expose `ETag`. Since TD-02 builds the list server-side from `ListParts`, this matters only for the future frontend loop (AMB-2: contract only in Phase 03).
- **Other:** `GetObjectCommand`, `PutObjectCommand` (thumbnail upload by the worker), `HeadObjectCommand`, and `CreateBucketCommand`/`HeadBucketCommand` (idempotent dev/test bootstrap, TD-05).

### @aws-sdk/s3-request-presigner

Used by: TD-02 (per-part URLs), TD-08 (internal URL for ffprobe/ffmpeg), TD-10 (playback/download).

- **API:** `getSignedUrl(client, command, { expiresIn })`. `expiresIn` is in seconds and defaults to **900** when omitted, so always pass `UPLOAD_URL_TTL_SECONDS` / `PLAYBACK_URL_TTL_SECONDS` (TD-04).
- **Upload parts:** `getSignedUrl(publicClient, new UploadPartCommand({ Bucket, Key, UploadId, PartNumber }), { expiresIn })`.
- **Playback:** `getSignedUrl(publicClient, new GetObjectCommand({ Bucket, Key }), { expiresIn })`. Range requests then work directly against storage.
- **Download:** the same, with `ResponseContentDisposition: 'attachment; filename="..."'` on the `GetObjectCommand`. It becomes the signed `response-content-disposition` query parameter (TD-10).
- **Worker input (TD-08):** presign `GetObjectCommand` with the **internal** client, so ffprobe/ffmpeg inside Compose reach `minio:9000`.
- **Signed headers:** non-`x-amz-*` headers (e.g. `content-type`) are enforced only when listed in `signableHeaders: new Set([...])`. Not needed for `UploadPart`.
- **Access rule (TD-10 revision, AMB-1):** URLs are issued only to the owner, and only for `status = ready`.
