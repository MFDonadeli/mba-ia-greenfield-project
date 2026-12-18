---
scope_type: phase
related_phases: [3]
status: decided
date: 2026-12-17
scope_description: "Upload and background processing of videos: queue technology, direct-to-storage resumable upload of up to 10GB, upload-completion signalling, object-storage endpoints/env contract/bucket layout/local image, video worker topology and FFmpeg invocation, unique public video identifier, streaming/download delivery, video status lifecycle, the test strategy for the new infrastructure, the accepted video input policy, and the S3 client library."
---

# Technical Decisions — Phase 03: Upload e Processamento de Vídeos

_Subprojects in scope:_

- `nestjs-project/` — owns every decision in this document: video entity and draft pre-registration, upload orchestration against S3-compatible storage, queue producer, the new video worker process (FFmpeg), unique public ID, playback/download URL issuance, and the Compose services (object storage + worker).
- `next-frontend/` — no frontend-only TD. Phase 03 has no screen bullet. The browser-facing contracts it inherits are decided here as `Cross-layer` TDs (TD-02 upload handshake, TD-03 completion call, TD-09 public ID/URL shape, TD-10 playback/download URLs). Per `next-frontend-config-base/TD-03` (strict BFF), the browser never calls NestJS directly. Video **bytes** go straight between the browser and object storage via presigned URLs, which that TD already anticipated ("object storage URLs will need a separate mechanism"). Uploader library and player are left to the phases that build those screens.

**Fixed constraints (given, not reopened):**

- Object storage is **S3-compatible**: MinIO in Docker locally, Amazon S3 in production. This document decides _how_ storage is used (buckets/keys, presigning, endpoints, which MinIO image), not _which_ storage.
- Everything runs in Docker Compose; internal hosts are Compose service names (root `CLAUDE.md` → Docker Networking).
- Inherited: Joi env validation + namespaced `registerAs` configs (`phase-01-configuracao-base/TD-02`, `TD-03`). Custom JWT guards (`phase-02-auth/TD-02`). `class-validator` DTOs (`phase-02-auth/TD-06`). `{ statusCode, error, message }` domain errors (`phase-02-auth/TD-07`). Strict BFF on the frontend (`next-frontend-config-base/TD-03`).

**Installed stack checked (`nestjs-project/package-lock.json` / `node_modules`):** `@nestjs/common` / `@nestjs/core` 11.1.16, `@nestjs/config` 4.0.3, `@nestjs/typeorm` 11.0.1, `typeorm` 0.3.28, `pg` 8.20.0, `joi` 18.1.2, TypeScript 5.9.3. Runtime image is `node:25.6.0-slim` (Debian trixie). Postgres image is `postgres:17`.

---

## TD-01: Background Job Queue Technology

**Scope:** Backend

**Capability:** Serviço de processamento em segundo plano (filas)

**Context:** `project-plan.md` and `docs/diagrams/software-arch.mermaid` leave the Message Queue as **TBD**. This is the main stack decision of the phase. The workload is small but long-running: **one processing job per uploaded video**, each taking seconds to minutes (ffprobe + thumbnail on a file of up to 10GB). It also needs one periodic job (abandoned-upload sweep, TD-11). What matters is retries with backoff, idempotent enqueue (a retried "complete" must not double-process), detection of crashed workers, NestJS integration, and the cost of another Compose service. Raw throughput does not matter here.

New since the plan was written: **BullMQ 6.0.0 (2026-07-30) added a PostgreSQL backend** next to Redis. `@nestjs/bullmq` 12.x (peer: `bullmq ^6`, `@nestjs/common ^10 || ^11 || ^12`) passes a `backendFactory` through to BullMQ. So "BullMQ" now comes in two infrastructure variants, listed separately below.

**Options:**

### Option A: BullMQ on Redis/Valkey (`bullmq` 6.x + `@nestjs/bullmq` 12.x)
- The de-facto NestJS queue. It has an official Nest module (`BullModule.forRootAsync`, `registerQueue`, `@Processor` + `WorkerHost`). Jobs support `attempts` + `backoff` (fixed/exponential/custom) and `UnrecoverableError` (fail without retry). A custom `jobId` makes a duplicate `add` a no-op, which gives idempotent enqueue. Stalled-job detection moves jobs whose lock expired (crashed worker) back to wait. Job schedulers (`upsertJobScheduler`) handle periodic jobs.
- **Pros:** Most-documented path in the NestJS ecosystem. Richest feature set (flows, rate limiting, events, dashboards). Fastest backend.
- **Cons:** Adds a **new stateful service** to Compose (and later to production) with its own persistence settings. Redis requires `maxmemory-policy noeviction` for BullMQ. Redis 8.x is tri-licensed (RSALv2/SSPLv1/AGPLv3), so Valkey (`valkey/valkey:9.x`, BSD) is the license-neutral choice. New env keys (`REDIS_HOST`/`PORT`). Throughput we will never use.

### Option B: BullMQ on PostgreSQL (`bullmq` 6.x `createPostgresBackend` + `@nestjs/bullmq` 12.x `backendFactory`)
- Same BullMQ API and Nest module as A, but jobs live in a dedicated `bullmq` schema in the **existing Postgres 17**. State transitions run as SQL functions in transactions, and workers wake through `LISTEN/NOTIFY`. Requires PG ≥13 (14+ recommended) and the `pg` package (already installed). The schema is **not** migrated automatically on Node: use `migrate: true` on the connection or call `runMigrations()` from a deploy step.
- **Pros:** **Zero new services** and zero new env keys (reuses `DB_*`). Same `attempts`/`backoff`/`UnrecoverableError`/custom `jobId`/stalled-check/job-scheduler semantics as A. The docs' feature-parity section lists only Redis-specific escape hatches as missing. Moving to Redis later is a `backendFactory` swap, and processors are unchanged. The queue schema stays outside TypeORM's `public` schema and migrations.
- **Cons:** **Young**: the Postgres backend shipped 4.5 months ago (latest 6.7.15), and the changelog still carries Postgres-specific fixes in the 6.7.x line. About 1.5–2× lower throughput than Redis per BullMQ's docs (irrelevant at one job per upload). Each worker holds a dedicated long-lived `LISTEN` connection, which counts against Postgres `max_connections`. Far fewer community examples than A.

### Option C: pg-boss (`pg-boss` 12.x)
- Postgres-native job queue built on `SKIP LOCKED`, stored in its own `pgboss` schema. Per-queue `retryLimit`, `retryDelay`, `retryBackoff`, `deadLetter` queue, `singletonKey` / `singleton` policy for dedup, `expireInSeconds` / heartbeat for stuck jobs, and cron `schedule()`. Requires Node ≥22.12 and PG ≥13 (both met). Ships a CLI for migrations.
- **Pros:** **Zero new services** like B, and a long track record as a Postgres-only queue. Dead-letter queues are first-class. Small API surface.
- **Cons:** **No first-party NestJS module.** It needs a hand-written provider (start/stop on `OnModuleInit` / `OnApplicationShutdown`, handler registration). That is consistent with the team's "custom over wrapper" stance in `phase-02-auth/TD-02`, but it is code we own and test. The `work()` handler receives job batches (arrays), a slightly different model from per-job processors. A second Postgres connection pool next to TypeORM's.

### Option D: RabbitMQ (`rabbitmq:4.x-management` + `@golevelup/nestjs-rabbitmq` or `@nestjs/microservices` RMQ transport)
- A message broker, not a job queue. Durable queues with publisher confirms and consumer acks. Delayed retries need dead-letter exchanges + TTL or the delayed-message plugin. Quorum queues provide a delivery limit.
- **Pros:** Strong delivery guarantees and routing. Language-agnostic if a non-Node worker ever appears. MinIO can publish bucket events to AMQP natively.
- **Cons:** **New service** plus the most new concepts (exchanges, bindings, DLX). No job state, progress, scheduler or backoff out of the box, so they must be rebuilt on top. Version friction: `@golevelup/nestjs-rabbitmq` 9.3 peers `@nestjs/common ^11.1.24` (installed: 11.1.16), and `@nestjs/microservices@latest` is 12.x (Nest 12), so the 11.x line must be pinned. Overkill for one job type.

**Recommendation:** **Option B (BullMQ on PostgreSQL)**. The volume (one job per upload plus one periodic sweep) does not justify a new stateful service, and Postgres 17 is already in Compose and in the production plan. B keeps the official `@nestjs/bullmq` integration (`@Processor`/`WorkerHost`, DI, `registerQueue`) and every reliability primitive this phase needs (`attempts` + exponential `backoff`, `UnrecoverableError`, idempotent `jobId`, stalled-job recovery, job schedulers). It also leaves a no-code-change exit to Redis (Option A) if load ever requires it. What is lost: maturity. The Postgres backend is under six months old. **Option C (pg-boss) is close to equivalent** in capability and is the conservative pick if the team does not want to depend on a backend this new. Then the cost is a small custom Nest provider instead of an official module. A and D add a service for no benefit at this scale. If B is chosen, pin an exact `bullmq` minor and run `runMigrations()` explicitly (not `migrate: true` at runtime) so schema changes are deliberate.

**Decision:** A (BullMQ on Redis/Valkey)

**Note:** Decision deliberately diverged from the Recommendation (B). The challenge statement requires real object-storage, queue and worker services running in Compose ("Não ter fila, worker e storage reais subindo no Compose" is an automatic fail). A dedicated queue service makes that explicit, and BullMQ's PostgreSQL backend is under six months old. Use `valkey/valkey` (BSD license) started with `maxmemory-policy noeviction`, as BullMQ requires. The queue env keys are added to the TD-04 contract.

**Libraries:** bullmq, @nestjs/bullmq, ioredis

**Revisions:**
- 2026-12-17 — `@nestjs/bullmq` pinned to 11.0.5 instead of 12.0.2, with `bullmq` 6.7.15 (11.0.5 peers accept `bullmq` ^6 and `@nestjs/common` ^11). Rationale: 12.x is ESM-only and the project's Jest/ts-jest setup is CommonJS.
- 2026-12-17 — `ioredis` 5.11.1 added as the Redis client (optional peer of `bullmq` 6, `>=5.0.0`). Rationale: `ioredis` 6.x conflicts with the `ioredis` peer `^5.0.4` of `typeorm` 0.3.28 (npm ERESOLVE); 5.11.1 satisfies both.

---

## TD-02: Resumable Large-File Upload Protocol (≤10GB, bytes never through the API)

**Scope:** Cross-layer

**Capability:** Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance

**Context:** Files up to 10GB must upload "without impacting performance" and, per `project-plan.md` § Pontos de Atenção, "permitir retomar em caso de falha de conexão". Bytes must not stream through the NestJS API. The protocol fixes the handshake on both sides: the backend endpoints and the browser upload loop. Hard S3 limits (AWS "Amazon S3 multipart upload limits"): **10,000 parts** max, part size **5 MiB–5 GiB** (last part exempt), single `PutObject` max **5 GiB**.

**Options:**

### Option A: S3 multipart upload with per-part presigned URLs
- API: `CreateMultipartUpload` at initiate (TD-11 draft row created in the same request). It then hands out presigned `UploadPart` URLs on demand. The browser `PUT`s each part straight to storage and keeps the returned `ETag`s. The API runs `CompleteMultipartUpload` (TD-03) or `AbortMultipartUpload`. Resume: the API calls `ListParts` and the client re-sends only the missing parts.
- **Pros:** Native to S3 and MinIO, so no extra server. Parallel parts and per-part retry, so a dropped connection costs at most one part. Resumable across page reloads, since `uploadId` stays server-side and parts persist in storage. The API only signs URLs (offline HMAC, no I/O).
- **Cons:** The browser needs CORS that **exposes the `ETag` header**. MinIO allows CORS for all origins by default (`MINIO_API_CORS_ALLOW_ORIGIN`, default `*`, no per-bucket CORS API). S3 needs a bucket CORS rule with `ExposeHeaders: ETag`. Presigned `UploadPart` uses `UNSIGNED-PAYLOAD`, so per-part size can't be capped at signing time and size must be checked at completion. Abandoned uploads leave hidden parts that cost storage until aborted.

### Option B: tus resumable protocol (`@tus/server` 2.x + `@tus/s3-store`, or standalone `tusd`)
- Open protocol: `POST` creates, `PATCH` appends at an offset, `HEAD` reads the offset to resume. `@tus/s3-store` maps it onto S3 multipart (default 8 MiB parts, `maxMultipartParts` 10,000) and has `expirationPeriodInMilliseconds` + `deleteExpired()` for cleanup.
- **Pros:** Standard resume semantics with mature clients (tus-js-client, Uppy). Byte-level resume offset. Built-in expiration extension.
- **Cons:** **Every byte passes through the tus server.** Mounted in NestJS, that is exactly the API load this phase must avoid. Run standalone (`tusd` container), it is one more service plus a hooks integration back to the API for auth, draft creation and completion. It also double-buffers parts (server memory/disk, then S3). Its benefit over A (resume) is something A already has.

### Option C: Single presigned `PUT` (or presigned `POST` policy)
- The API presigns one `PutObject` (or a `POST` policy with `content-length-range`) and the browser uploads the whole file in one request.
- **Pros:** Simplest possible client and server code. A `POST` policy can enforce a max size.
- **Cons:** **Cannot satisfy the bullet.** S3 caps a single `PUT`/`POST` at **5 GiB**, half the 10GB requirement. No resume: a failure at 9GB restarts from zero. One long request is fragile on consumer networks. Listed only for completeness.

**Recommendation:** **Option A (S3 multipart + per-part presigned URLs)**. It is the only option that meets 10GB, resumability and "bytes never touch the API" with no new service. Parameters to carry into planning:
- **Size ceiling:** the declared size is validated at initiate (`≤ 10 GiB = 10 × 1024³` bytes; the plan says "10GB", and binary GiB is the more generous reading).
- **Part size:** fixed, server-dictated **16 MiB** (configurable, floor 5 MiB). That gives **≤640 parts** for 10 GiB, far below the 10,000 cap, and a retry never loses more than 16 MiB. The 10,000-part limit only matters below about 1.05 MiB/part, which S3's 5 MiB floor already rules out.
- **URL issuance:** presigned part URLs are issued **on demand in batches** with short expiry (e.g., 1h), not all at once. A 10 GiB upload at 20 Mbit/s takes about 70 min and would outlive a single batch.
- **Resume:** the client calls a "list uploaded parts" endpoint backed by `ListParts`.
- **Completion:** see TD-03. The server builds the part list from `ListParts` and does not trust the client's list. It rejects the upload if the summed size differs from the declared size or exceeds the ceiling.
- **Abort:** an explicit endpoint calls `AbortMultipartUpload`. Abandoned uploads are covered by TD-11 (app sweep), an S3 lifecycle rule `AbortIncompleteMultipartUpload` (`DaysAfterInitiation: 1`) in production, and MinIO's built-in stale-upload sweep (`MINIO_API_STALE_UPLOADS_EXPIRY`, default 24h) locally.
- **Frontend side:** a part-upload loop (hand-written or an off-the-shelf S3-multipart uploader) talking to storage directly, while initiate/sign/list/complete/abort go through BFF Route Handlers.

**Decision:** A (S3 multipart upload with per-part presigned URLs)

**Libraries:** @aws-sdk/client-s3, @aws-sdk/s3-request-presigner

**Revisions:**
- 2026-12-17 — Phase 03 delivery boundary (AMB-2): backend only (NestJS API + video worker + Compose services). "Upload de até 10GB funcional" is proven by e2e tests that play the client role against MinIO. The frontend side described in this TD (BFF Route Handlers for initiate/sign/list/complete/abort and the part-upload loop) is recorded as the contract for the phase that builds the screens. Rationale: the challenge statement defines this phase as backend, and Phase 03 has no screen bullet.

---

## TD-03: Upload-Completion Signal and Processing Trigger

**Scope:** Cross-layer

**Capability:** Transversal — covers: "Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance", "Processamento automático do vídeo após upload (extração de duração e metadados)"

**Context:** With direct-to-storage upload (TD-02), the API does not see the bytes arrive. Something must tell it that the object is complete so it can move the video to `processing` and enqueue the job (TD-01). This affects the browser flow (an explicit call or not) and the infrastructure (storage → API eventing or not). Depends on TD-01 and TD-02.

**Options:**

### Option A: Client-driven `complete` endpoint
- After the last part, the client (via the BFF) calls `POST /videos/{id}/upload/complete`. The API runs `ListParts` → validates the size → `CompleteMultipartUpload` → sets status `processing` → enqueues with `jobId = process-{videoId}`.
- **Pros:** With multipart, **someone must call `CompleteMultipartUpload` anyway**, and it is the API that holds `uploadId` and does the validation, so the completion signal comes for free. Same mechanism on MinIO and S3. Synchronous, so the client gets an immediate success or failure (size mismatch, missing parts). Idempotent: a repeated call finds the status already advanced and returns the same result, and `jobId` dedup prevents a second job. Trivial to test end-to-end.
- **Cons:** If the client disappears after uploading all parts but before calling `complete`, the upload stays incomplete. It is then resumable on return (`ListParts`) or reclaimed by the sweep (TD-11). A crash between DB commit and enqueue needs a recovery path (the sweep can re-enqueue `processing` videos that have no live job, and the idempotent `jobId` makes that safe).

### Option B: Storage bucket notification
- MinIO publishes `s3:ObjectCreated:CompleteMultipartUpload` to a webhook (`MINIO_NOTIFY_WEBHOOK_*`), AMQP, or straight to a Postgres table (`MINIO_NOTIFY_POSTGRES_*`). In production, S3 → EventBridge/SQS/SNS. The API (or worker) consumes the event and enqueues.
- **Pros:** Fires even if the client never comes back. Also catches objects written by other paths.
- **Cons:** **Does not remove the need for A:** a multipart upload only creates an object after someone calls `CompleteMultipartUpload`, so the event fires only after the A-style call anyway (or after the client is trusted to complete via a presigned complete, which drops server-side size validation). **Two different eventing stacks** (MinIO notify config vs AWS EventBridge/SQS) break dev/prod parity. A webhook endpoint needs its own auth, and events are async, retried, and unordered. More test infrastructure.

**Recommendation:** **Option A (client-driven `complete` endpoint)**. With multipart, the completion call is a mandatory step that the API owns. Making it also the processing trigger needs no new infrastructure, works the same on MinIO and S3, and gives synchronous validation feedback. The failure windows (client gone before `complete`, crash between commit and enqueue) are closed by the idempotent `jobId` and the periodic sweep in TD-11, not by a second eventing system. B only adds value when the API is not the one completing uploads, which is not the case here.

**Decision:** A (Client-driven `complete` endpoint)

---

## TD-04: Object-Storage Endpoints (Internal vs Public) and Env-Key Contract

**Scope:** Backend

**Capability:** Serviço de armazenamento de arquivos (vídeos e thumbnails)

**Context:** Services reach MinIO by service name (`http://minio:9000`), but presigned URLs are opened by the **browser**, which must use a host it can resolve (`http://localhost:9000` in dev, the S3 regional endpoint in prod). **SigV4 signs the `Host` header**, so a URL presigned for `minio:9000` **cannot** be rewritten to `localhost:9000` afterwards: the signature breaks. The env keys are cited in the Joi schema (`src/config/env.validation.ts`), `compose.yaml`, `.env.example`, a new `storage.config.ts`, and the worker, so they form a cross-component contract.

**Options:**

### Option A: Two endpoints, two S3 clients: internal for I/O, public for presigning only
- `S3_ENDPOINT` (internal) configures the client used for real calls (`CreateMultipartUpload`, `ListParts`, `Complete`, `HeadObject`, worker reads/writes). `S3_PUBLIC_ENDPOINT` configures a second client used **only** by `getSignedUrl` for browser-facing URLs. Presigning is an offline HMAC, so that client never opens a connection. In production both are unset, and the SDK resolves the AWS regional endpoint.
- **Pros:** Correct signatures on both sides. Complies with the "service names inside Compose" rule. No hosts-file or proxy tricks. Prod needs no special casing. Tests in the `nestjs-api` container set both keys to `http://minio:9000`, because `localhost` inside the container is the container itself.
- **Cons:** Two client instances to wire. Presigned URLs for the **worker** (TD-08) must come from the internal client, so that rule has to be made explicit in code.

### Option B: One hostname resolvable from both browser and containers
- A single endpoint whose name resolves everywhere, e.g., add `minio` to the developer's hosts file, or use `host.docker.internal` / a `*.localhost` name routed back to the published port.
- **Pros:** One client, one key.
- **Cons:** Needs changes on each developer machine (hosts file) or routes container traffic through the host (`host.docker.internal`), which contradicts the project's Docker networking rule. Breaks silently on a fresh machine. Prod has no equivalent issue, so this is purely dev friction.

### Option C: Reverse proxy fronting storage on the app origin
- A proxy (nginx/Caddy, or a Next.js rewrite) exposes storage under e.g. `/storage/*`. URLs are presigned for the public origin, and the proxy forwards to `minio:9000` with the original `Host` preserved.
- **Pros:** Same-origin URLs for the browser, so no CORS. One public hostname.
- **Cons:** Another service (or Next.js rewrite rules that would carry 10GB of traffic through the Next server, which conflicts with TD-02). `Host` preservation must be exact or signatures fail. Production on S3 doesn't need it, so it's dev-only complexity.

**Recommendation:** **Option A (internal + public endpoint, presign-only public client)**. It is the only option that keeps signatures valid without host-machine edits or an extra service, and it collapses naturally in production (both unset → AWS). Proposed canonical keys (Joi → `storage` namespace via `registerAs` → `.env.example` → `compose.yaml`):

| Key | Joi rule (proposal) | Dev value (`.env.example`) | Notes |
|-----|--------------------|----------------------------|-------|
| `S3_ENDPOINT` | `uri`, optional | `http://minio:9000` | Internal; unset in prod (AWS). Never default to `localhost`. |
| `S3_PUBLIC_ENDPOINT` | `uri`, optional; falls back to `S3_ENDPOINT` | `http://localhost:9000` | Browser-facing; used only for presigning. Tests: `http://minio:9000`. |
| `S3_REGION` | string, default `us-east-1` | `us-east-1` | MinIO accepts any region; S3 needs the real one. |
| `S3_ACCESS_KEY_ID` | string, required | `streamtube` | Dev: also used as `MINIO_ROOT_USER`. |
| `S3_SECRET_ACCESS_KEY` | string, required | `streamtube-secret` | Dev: also used as `MINIO_ROOT_PASSWORD` (MinIO requires ≥8 chars). |
| `S3_FORCE_PATH_STYLE` | `'true'\|'false'`, default `'false'` | `true` | Same string-boolean pattern as `SWAGGER_ENABLED`. `true` for MinIO. |
| `S3_BUCKET` | string, required | `streamtube-media` | See TD-05. |
| `UPLOAD_MAX_BYTES` | number, default `10737418240` | — | TD-02 ceiling (10 GiB). |
| `UPLOAD_PART_SIZE_BYTES` | number, min `5242880`, default `16777216` | — | TD-02 part size; tests may lower it to 5 MiB. |
| `UPLOAD_URL_TTL_SECONDS` | number, default `3600` | — | Presigned `UploadPart` expiry. |
| `PLAYBACK_URL_TTL_SECONDS` | number, default `21600` | — | Presigned `GetObject` expiry (TD-10). |
| `REDIS_HOST` | string, default `valkey` | `valkey` | Queue (TD-01 A). Compose service name; never default to `localhost`. |
| `REDIS_PORT` | `port`, default `6379` | `6379` | Queue (TD-01 A). |

The queue keys follow the decided TD-01 Option A: `REDIS_HOST` / `REDIS_PORT` are validated by Joi, registered in a namespaced queue config, and listed in `.env.example`. The `valkey` Compose service (`valkey/valkey`, BSD) runs with `--maxmemory-policy noeviction`, and API and worker reach it by service name. The `minio` Compose service gets `MINIO_ROOT_USER` / `MINIO_ROOT_PASSWORD` interpolated from the same `.env`, publishes `9000` (the S3 API the browser hits in dev), and uses a named volume.

**Decision:** A (Two endpoints, two S3 clients: internal for I/O, public for presigning only), with the TD-01 queue keys (`REDIS_*`) added to the env-key contract

**Libraries:** @aws-sdk/client-s3, @aws-sdk/s3-request-presigner

---

## TD-05: Bucket and Object-Key Layout and Access Policy

**Scope:** Backend

**Capability:** Transversal — covers: "Serviço de armazenamento de arquivos (vídeos e thumbnails)", "Geração automática de thumbnail a partir de um frame do vídeo"

**Context:** Originals and generated thumbnails must live somewhere with a defined key scheme and access policy. The bucket names appear in env/compose/bootstrap (TD-04), and the key scheme is shared by the API (upload target, URL issuance) and the worker (read source, write thumbnail). Anonymous viewers must be able to watch (`project-plan.md` § Visão Geral), and later phases rely on **unlisted** videos being reachable only via a direct link, so storage URLs must not be guessable or listable.

**Options:**

### Option A: Single private bucket, per-video prefix keyed by the internal UUID
- One bucket (`streamtube-media`), no public policy. Keys: `videos/{videoUuid}/source` (original) and `videos/{videoUuid}/thumbnail.jpg`. **All** reads go through short-lived presigned URLs. The original filename is stored only in the DB and used for `Content-Disposition` (TD-10).
- **Pros:** One bucket, one policy, nothing public, nothing listable. Unlisted and draft content is protected by construction. Keys don't depend on the public ID format (TD-09) or user-controlled filenames. Deleting a video means deleting one prefix.
- **Cons:** Thumbnails in future listings need a presigned URL each (cheap offline HMAC, but URLs change per request, so browser caching is weaker unless signing time is bucketed).

### Option B: Two buckets: private `videos`, public-read `thumbnails`
- Originals are private and presigned. Thumbnails live in a bucket with anonymous `GetObject`, at stable unsigned URLs (`{publicEndpoint}/thumbnails/{videoUuid}.jpg`).
- **Pros:** Stable, cacheable, CDN-friendly thumbnail URLs. No signing for listings.
- **Cons:** Two buckets in env/compose/bootstrap/IAM. Thumbnails of draft/unlisted videos are publicly fetchable to anyone holding the UUID (unguessable, but not revocable). The public-bucket policy must be set up on both MinIO and S3.

### Option C: Single bucket, public-read only on the `thumbnails/` prefix
- Same as A, plus a bucket policy granting anonymous `GetObject` on `thumbnails/*`.
- **Pros:** Stable thumbnail URLs with one bucket.
- **Cons:** Same exposure as B. Prefix-scoped public policies are easy to widen by mistake. Two access models inside one bucket.

**Recommendation:** **Option A (single private bucket, UUID-keyed prefixes, presigned everything)**. Phase 03 only has to store and serve, and A does that with one policy and no public surface, which the unlisted/draft semantics of later phases depend on. Thumbnail caching for listing grids is a Phase 07 concern. If it becomes material, B or C can be added then without moving originals. **B and C are roughly equivalent to each other**; the trade-off against A is caching vs exposure. Bucket creation: dev/test bootstrap creates the bucket idempotently (e.g., on API start when `NODE_ENV !== 'production'`). In production, infrastructure provisions it together with the CORS rule (TD-02) and the `AbortIncompleteMultipartUpload` lifecycle rule.

**Decision:** A (Single private bucket, per-video prefix keyed by the internal UUID)

---

## TD-06: Local MinIO Image Source and Pin

**Scope:** Repo-wide

**Capability:** Serviço de armazenamento de arquivos (vídeos e thumbnails)

**Context:** The constraint says "MinIO in Docker locally". Checking the distribution against primary sources on 2026-12-17:
- `hub.docker.com/v2/repositories/minio/minio/` and `.../minio/mc/` return **404**: the official images are gone from Docker Hub.
- `quay.io/minio/minio` rejects anonymous API access (401).
- The GitHub repo `minio/minio` is **`archived: true`** (last push 2026-04-24).
- Third-party reports agree that community image publishing stopped in Oct 2025 (source-only releases) and the Docker Hub repo was later removed. MinIO itself published no dated notice.
- `bitnami/minio` has **no tags**. `bitnamilegacy/minio` is frozen at `2025.7.23-debian-12-r5` (pushed 2025-08-19).
- `cgr.dev/chainguard/minio` is **active** (rebuilt 2026-12-16). It is free only as `latest` / `latest-dev` (versioned tags need a subscription). It is distroless, runs as UID 65532, entrypoint `/usr/bin/minio`. There is also `cgr.dev/chainguard/minio-client`.

The Compose file must pin something reproducible.

**Options:**

### Option A: Chainguard image pinned by digest
- `image: cgr.dev/chainguard/minio:latest@sha256:3614fc2e165a6ac257b6481a0ce244522e3caeff331dae97ce80620cf1720486` (index digest observed 2026-12-17), bumped deliberately.
- **Pros:** Pullable anonymously today and actively rebuilt with CVE patches. The digest pin is fully reproducible even though the free tag is mutable. Small, non-root image.
- **Cons:** The free tier has no version tags, so the digest is the only pin and "which MinIO release is this" isn't visible in the tag. Distroless: no shell/`curl`/`mc` for a Compose `healthcheck` (use the `latest-dev` variant or a readiness probe from the API side). Patches an **archived upstream**, so long-term it depends on one vendor's goodwill.

### Option B: `bitnamilegacy/minio:2025.7.23-debian-12-r5`
- Frozen Bitnami build of a mid-2025 MinIO release.
- **Pros:** Human-readable version tag. Has a shell, so healthchecks are easy.
- **Cons:** **Never updated again**: accumulating CVEs, a namespace explicitly marked legacy, and could be removed like `minio/minio` was.

### Option C: Build MinIO from the archived source in-repo
- A small Dockerfile builds a tagged release from the archived `minio/minio` source (Go) and Compose builds it locally.
- **Pros:** No registry dependency. The exact release is explicit.
- **Cons:** A Go toolchain build in every fresh environment (slow first `compose up`). We own patching of an archived codebase. More repo surface for a dev-only service.

**Recommendation:** **Option A (Chainguard image pinned by digest)**. It is the only maintained, anonymously pullable build today, and the digest pin gives the reproducibility a version tag would. Production is S3, so the image only has to be a faithful local S3 for dev/test. Record the digest and observation date in `compose.yaml`. **Risk flag (out of this phase's scope, not reopened here):** upstream MinIO is archived. If Chainguard stops publishing, the constraint "MinIO locally" itself should be revisited in a separate ad-hoc research (S3-compatible alternatives). TD-04's env contract is storage-agnostic and would survive that switch.

**Decision:** A (Chainguard image pinned by digest)

**Note:** The plan must define the `minio` service healthcheck, because the distroless image has no shell. One option is to also pin the digest of the `latest-dev` variant (which has a shell). The goal is that API and worker can use `depends_on` with `condition: service_healthy`.

---

## TD-07: Video Worker Runtime Topology and FFmpeg-Capable Image

**Scope:** Backend

**Capability:** Transversal — covers: "Serviço de processamento em segundo plano (filas)", "Processamento automático do vídeo após upload (extração de duração e metadados)", "Geração automática de thumbnail a partir de um frame do vídeo"

**Context:** The architecture diagram defines a separate **Video Worker** container that consumes the queue and updates DB and storage. CPU-heavy FFmpeg work must not run in the API process. The decision is how the worker's code and image relate to the API. It shapes `nest-cli.json`, `package.json` scripts, `Dockerfile(s)`, `compose.yaml`, and how tests run the worker.

**Options:**

### Option A: Same codebase and image, second entrypoint and Compose service
- Add `src/worker.ts`, which boots `NestFactory.createApplicationContext(WorkerModule)` (no HTTP server). `WorkerModule` imports only what it needs (config, TypeORM, storage, queue processor). The API imports the queue **producer** only. Compose gets a `video-worker` service built from the same Dockerfile with a different command. FFmpeg (`ffmpeg` + `ffprobe`) is installed in the shared image (Debian trixie package, 7.1.x series), so integration tests inside `nestjs-api` can run it too.
- **Pros:** Shares entities, config schema, storage module and status logic, so nothing is duplicated and nothing drifts. One `package.json`, one lint/tsc/test pipeline (DoD unchanged). The `WorkerModule` boundary enforces single responsibility at module level. Scales independently (`--scale video-worker=N`).
- **Cons:** The API image also carries FFmpeg (about 100 MB+ extra) unless a production multi-stage build splits targets later. Discipline is needed so `AppModule` never imports the processor (otherwise the API would also consume jobs).

### Option B: Nest monorepo mode: `apps/api`, `apps/worker`, `libs/*`
- Convert the project to Nest CLI monorepo layout with shared libraries.
- **Pros:** Hard physical separation and per-app builds. Each image ships only what its app needs.
- **Cons:** **Restructures the whole existing project** (paths, `tsconfig` paths, Jest roots, TypeORM CLI data source, e2e config), a large refactor mixed into a feature phase, which the scope rules forbid. Same benefits as A for a two-process system.

### Option C: Separate standalone worker package (plain Node, no Nest)
- A new subproject (e.g., `video-worker/`) with its own `package.json`, DB access and S3 client.
- **Pros:** Minimal runtime. Fully independent lifecycle.
- **Cons:** Duplicates entities/status rules/config validation or forces a shared package (monorepo tooling not in place). Two lint/test/DoD pipelines. Drift risk on the `videos` table contract.

**Recommendation:** **Option A (same codebase, second entrypoint, separate `video-worker` service)**. It matches the diagram's separate container while reusing the domain code the worker must agree with (entity, status transitions, storage keys). It also keeps one DoD pipeline. Installing Debian's `ffmpeg` package in the shared dev image is what makes TD-12's "run it for real" tests possible inside the existing `nestjs-api` container. Splitting production images into multi-stage targets is a Phase 07 deploy concern. BullMQ's in-API sandboxed processors (child processes) were not considered: they keep FFmpeg in the API container, against the diagram.

**Decision:** A (Same codebase and image, second entrypoint and Compose service)

---

## TD-08: Media Probing and Thumbnail Extraction: Invocation Strategy

**Scope:** Backend

**Capability:** Transversal — covers: "Processamento automático do vídeo após upload (extração de duração e metadados)", "Geração automática de thumbnail a partir de um frame do vídeo"

**Context:** The worker must extract duration and metadata (container, codecs, resolution, bitrate) and grab one frame as a thumbnail from files up to 10GB. Two coupled questions: **how** to call FFmpeg (library wrapper vs direct process), and **how the worker reads the source** (download vs read over HTTP). Depends on TD-07 (binaries in the image).

**Options:**

### Option A: Direct `child_process` (`execFile`/`spawn`) of `ffprobe`/`ffmpeg`, reading from an internal presigned URL
- `ffprobe -v error -print_format json -show_format -show_streams <url>`, parsed into a typed DTO. `ffmpeg -ss <t> -i <url> -frames:v 1 -q:v 2 thumbnail.jpg` (small temp file, then `PutObject`). `<url>` is a presigned `GetObject` from the **internal** client (TD-04). FFmpeg's HTTP input does Range requests, so it reads headers and the target frame without pulling 10GB. Explicit timeouts and `stderr` capture. `execFile` with an args array means no shell.
- **Pros:** No third-party wrapper to go stale. Full control over args, timeouts and error mapping (e.g., "no video stream" → `UnrecoverableError`, TD-11). Fully typed. No 10GB download to worker disk. Easy to unit-test (mock `execFile`) and integration-test (real binary + fixture).
- **Cons:** We own the arg building and JSON typing (small: two commands). If an input's index is at the end of the file (MP4 `moov` atom last), FFmpeg issues extra Range requests (still not a full download).

### Option B: `fluent-ffmpeg` wrapper
- Fluent JS API over the same binaries, with `ffprobe()` and `screenshots()` helpers.
- **Pros:** Familiar API with many examples.
- **Cons:** **Deprecated on npm ("Package no longer supported") and its GitHub repository is archived**, so no fixes or security updates. Types come from a separate `@types` package. Adds an abstraction over two commands we can call directly.

### Option C: Download the source to a worker volume, then run FFmpeg on the local file
- `GetObject` stream to a temp file (or a shared volume), then probe and extract locally, then delete.
- **Pros:** Local file I/O is the most predictable FFmpeg input. No HTTP-input edge cases.
- **Cons:** Up to 10GB of disk and network per job just to read metadata and one frame. Temp-space sizing and cleanup on crash. Slower. Mostly wasted work for this phase's needs.

**Recommendation:** **Option A (direct `execFile` of ffprobe/ffmpeg over an internal presigned URL)**. The phase needs two well-defined commands. A maintained wrapper adds nothing, and the most common one (B) is deprecated and archived. Reading over HTTP Range avoids moving 10GB per job. C is the fallback if HTTP input proves flaky for some containers, and it only changes the input argument, not the design. The thumbnail frame time (e.g., `min(1s, duration/2)`, or a percentage of duration) is an implementation detail for planning.

**Decision:** A (Direct `child_process` of `ffprobe`/`ffmpeg`, reading from an internal presigned URL)

---

## TD-09: Unique Public Video Identifier (URL Strategy)

**Scope:** Cross-layer

**Capability:** URL única por vídeo, sem conflito com outros vídeos

**Context:** `project-plan.md` § Pontos de Atenção asks for "uma URL curta e única que nunca conflite com outro vídeo". The identifier appears in API routes (`/videos/{publicId}`), frontend routes, and shared links, so it is a backend↔frontend contract. Later phases make **unlisted** videos reachable only via direct link, so the ID must also be **unguessable and non-enumerable**. It must exist when the draft is created (TD-11), before any title exists. The table keeps its internal UUID primary key, matching existing entities. The public ID is a separate unique column.

**Options:**

### Option A: Random short ID: 64-bit random, base64url, 11 chars (YouTube-style), generated with `node:crypto`
- `randomBytes(8).toString('base64url')` gives 11 chars of `[A-Za-z0-9_-]`. Stored in `public_id varchar(11) UNIQUE`. On a unique violation (Postgres `23505`), regenerate and retry (bounded, e.g., 3 attempts, then a 500 domain error). Route params validated by `^[A-Za-z0-9_-]{11}$`.
- **Pros:** Short and URL-safe. Unguessable (2⁶⁴ space; at 1M videos the per-insert collision probability is about 5×10⁻¹⁴, and the retry makes it harmless anyway). The DB unique index is the actual guarantee, with no in-app pre-check race. No dependency (`node:crypto`). Immutable, independent of title edits.
- **Cons:** Not human-meaningful. Needs a retry loop on insert (a few lines, rarely exercised, which must be tested by forcing a collision).

### Option B: UUID as the public ID (expose the primary key or a separate v4/v7)
- Use the entity's UUID in URLs.
- **Pros:** Zero extra column or logic. Collision-free by construction.
- **Cons:** 36 chars is not "short" as the plan asks. v7 leaks creation time. Exposing the PK couples URLs to internal identity.

### Option C: Encoded sequential ID (Sqids/Hashids over a sequence)
- Encode the auto-increment value into a short string.
- **Pros:** Very short, deterministic, collision-free by construction.
- **Cons:** **Decodable and enumerable** (Sqids states it is not for security). Walking the sequence reveals every video, including unlisted ones, which breaks a planned feature. Adds a dependency and a sequence column.

### Option D: Slug from title (+ suffix)
- `meu-video-a1b2`.
- **Pros:** Readable, SEO-friendly.
- **Cons:** **The title doesn't exist at upload start** (draft pre-registration), and title editing (Phase 04) would change URLs or force a stale slug. Still needs a random suffix for uniqueness and unguessability, so it reduces to A with extra steps.

**Recommendation:** **Option A (11-char base64url from 64 random bits via `node:crypto`, unique index + bounded retry)**. It is the only option that is short, immutable, available at draft creation and unguessable, which the unlisted feature later depends on. `nanoid` would give the same result with a dependency. Note that `nanoid@6` declares `engines: ^22 || ^24 || >=26` and excludes the container's Node 25.6, so `node:crypto` is the simpler fit. On collision: the insert fails on the unique index, a new ID is generated, and the insert retries. After N failures the request returns a domain error. No pre-check `SELECT`.

**Decision:** A (Random short ID: 64-bit random, base64url, 11 chars, generated with `node:crypto`)

---

## TD-10: Streaming and Download Delivery

**Scope:** Cross-layer

**Capability:** Transversal — covers: "Reprodução via streaming (sem necessidade de download completo)", "Download do vídeo pelo usuário"

**Context:** Playback must start without downloading the whole file, and users must be able to download the file. Video bytes should not flow through NestJS (same reason as TD-02). The architecture diagram already has `Frontend → Object Storage: Streams`. Under strict BFF, the browser gets URLs through Next.js (RSC or Route Handler), not by calling NestJS. Depends on TD-04 (public endpoint) and TD-05 (private bucket).

**Options:**

### Option A: Presigned `GetObject` URLs: progressive playback via HTTP Range, download via `response-content-disposition`
- The API issues a short-lived presigned URL for `ready` videos (playback) and a second one signed with `ResponseContentDisposition: attachment; filename="<original name>"` (download). `<video src>` points at storage. Browsers issue `Range` requests, and S3/MinIO answer `206 Partial Content` natively (single range per request). Seeking fetches only the needed bytes. The BFF can embed the URL in the RSC payload or `302` to it from a Route Handler.
- **Pros:** **Satisfies "sem download completo" with no transcoding**: Range-based progressive playback is standard for MP4/WebM. Zero bytes through Node. Download uses the same mechanism with a header override (response overrides must be signed, so presigning gives that). Same behavior on MinIO and S3. Little code.
- **Cons:** No adaptive bitrate. Playback quality equals the uploaded file. **Codec support depends on the upload:** files the browser can't decode (e.g., some HEVC/MKV) won't play without transcoding, which is not in this phase's bullets and is recorded as a known limitation. URL expiry must exceed a viewing session (default 6h, TD-04), otherwise later Range requests fail mid-play. In production with temporary IAM credentials, URL validity is also capped by the credentials' lifetime.

### Option B: API proxies bytes with Range handling
- NestJS endpoint parses `Range`, calls `GetObject` with `Range`, and pipes a `206` response.
- **Pros:** Full control (per-request auth, view counting, hiding storage URLs).
- **Cons:** **Every watched byte passes through the API**, which directly contradicts "sem impacto na performance" and the BFF adds a second hop. Reimplements what storage does natively. Under strict BFF, Next.js would have to proxy it again.

### Option C: HLS (or DASH) packaging
- The worker transcodes or remuxes into segments plus a `.m3u8` playlist (optionally several renditions). The player uses native HLS (Safari) or `hls.js`.
- **Pros:** Adaptive bitrate, broad codec normalization, CDN-friendly segments.
- **Cons:** **Not required by the bullet**: Range already delivers "no full download". Heavy CPU per upload (up to 10GB inputs), multiplied storage, many presigned segment URLs (or a public/CDN path, conflicting with TD-05), and a player dependency on the frontend. A large scope increase.

**Recommendation:** **Option A (presigned GET: Range-based progressive playback + `Content-Disposition` download)**. HTTP Range plus `206` from object storage meets "reprodução via streaming sem necessidade de download completo" for browser-playable files, with no new processing and no bytes through NestJS or Next.js. Download is the same primitive with a signed header override. **HLS is not necessary for this phase's bullets**: adopt it only if a later requirement asks for adaptive bitrate or codec normalization. Who may request a URL (owner vs public vs unlisted) is governed by the visibility rules of Phases 04/05. This phase defines the mechanism and limits issuance to videos whose processing is `ready`.

**Decision:** A (Presigned `GetObject` URLs: progressive playback via HTTP Range, download via `response-content-disposition`)

**Libraries:** @aws-sdk/client-s3, @aws-sdk/s3-request-presigner

**Revisions:**
- 2026-12-17 — Phase 03 access rule for playback/download URLs (AMB-1): owner only. The request is authenticated by the inherited global JWT guard (`phase-02-auth/TD-02`) and checked for ownership (the video belongs to the user's channel). A non-owner gets a domain error mapped to 404, so existence is not revealed; no token → 401. URLs are issued only for videos with `status = ready`. Phases 04/05 widen access according to visibility (public/unlisted). Rationale: Phase 03 has no publication field, so every `ready` video is still unpublished and must not be reachable by anyone but its owner.

---

## TD-11: Video Status Lifecycle, Retry Policy and Abandoned Uploads

**Scope:** Backend

**Capability:** Transversal — covers: "Pré-cadastro automático do vídeo como rascunho ao iniciar o upload", "Processamento automático do vídeo após upload (extração de duração e metadados)", "Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance"

**Context:** A video row is created as a **draft** when upload starts, goes through processing, and ends ready or failed. Phase 04 adds "rascunho → publicação" and visibility, so the model chosen now decides whether Phase 04 extends a column or adds one. The TD also fixes who performs each transition (API vs worker), retry/failure policy, and what happens to uploads that are started and never finished. Depends on TD-01, TD-03.

**Options:**

### Option A: Single linear `status` enum
- `draft` (uploading) → `processing` → `ready` | `failed`. Phase 04 would add `published` to the same enum.
- **Pros:** One column, simple queries, matches the plan's wording.
- **Cons:** Mixes two independent axes. "Draft" means both "upload not finished" and "not published", so Phase 04 must split meanings or invent compound states (e.g., a published video can't be "processing"). Every new publication state multiplies with the processing states.

### Option B: Two orthogonal columns: publication `status` + `processingStatus`
- `status`: `draft` (the only value Phase 03 writes; Phase 04 adds publication). `processingStatus`: `awaiting_upload` → `processing` → `ready` | `failed`.
- **Pros:** Each axis has a single owner and simple transitions. Phase 04 adds publication without touching processing. Rules like "only `ready` can be published" become a one-line guard. The draft pre-registration bullet maps literally to `status = draft`.
- **Cons:** Two columns to keep consistent. Slightly more vocabulary for the frontend contract.

**Recommendation:** **Option B (two orthogonal columns)**. It meets Phase 03's "pré-cadastro como rascunho" literally and leaves Phase 04's draft → published flow free of processing states. Policies to carry into planning (they apply to either option):
- **Transitions and owners:**
  - API `initiate`: creates `status=draft, processingStatus=awaiting_upload` + `publicId` (TD-09) + `uploadId`.
  - API `complete` (TD-03): `awaiting_upload → processing`, then enqueue with `jobId=process-{videoId}`. BullMQ custom IDs must not contain `:`.
  - Worker success: `processing → ready` in one transaction with duration, metadata and thumbnail key.
  - Worker final failure: `processing → failed` with a stored `failureReason`.
  - The worker updates only `WHERE processingStatus = 'processing'`, which makes duplicate deliveries harmless.
- **Retry:** `attempts: 3`, exponential `backoff` starting around 30s, for transient errors (storage/DB/network, FFmpeg timeouts). Inputs FFmpeg can't parse or with no video stream throw `UnrecoverableError` and fail immediately. `failed` is terminal in Phase 03 (no re-processing bullet). Stalled jobs (worker crash) are re-queued by the queue's stalled-job check.
- **Abandoned uploads:** a periodic sweep job (queue job scheduler, e.g., hourly) handles drafts with `awaiting_upload` older than 24h: `AbortMultipartUpload`, then delete the draft row. The same sweep re-enqueues `processing` videos that have no live job (covers TD-03's commit-then-enqueue crash window, safe because of `jobId` dedup). Storage-side backstops are the same as TD-02: the S3 lifecycle rule (1 day) and MinIO's stale-upload expiry (24h). The 24h TTL matches both.

**Decision:** A (Single linear `status` enum): `draft → processing → ready | failed`

**Note:** Decision deliberately diverged from the Recommendation (B). The acceptance criterion literally requires the cycle "rascunho → processando → pronto/erro refletido no banco" in one status column: `draft → processing → ready | failed`. The Phase 04 concern is handled there with a separate publication field (`visibility`/`published_at`), and `status` stays the processing cycle. Every policy in the Recommendation still applies, with the single column replacing `processingStatus`: transition owners (API: initiate → `draft`, `complete` → `processing` + enqueue; worker: `processing` → `ready`/`failed`), `jobId=process-{videoId}`, `attempts: 3` + exponential `backoff`, `UnrecoverableError` for unparseable inputs, the guard `WHERE status = 'processing'` on worker updates, and the periodic sweep of `draft` videos older than 24h (`AbortMultipartUpload` + delete the draft row; re-enqueue `processing` videos with no live job).

---

## TD-12: Test Strategy for Storage, Queue and Worker

**Scope:** Backend

**Capability:** Transversal — covers: "Serviço de armazenamento de arquivos (vídeos e thumbnails)", "Serviço de processamento em segundo plano (filas)", "Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance", "Processamento automático do vídeo após upload (extração de duração e metadados)", "Geração automática de thumbnail a partir de um frame do vídeo"

**Context:** The phase adds three kinds of real infrastructure (S3-compatible storage, a queue, an FFmpeg worker). The project's testing pyramid (`nestjs-project/CLAUDE.md`) has unit `*.spec.ts` with no I/O, integration `*.integration-spec.ts` against real services, and e2e `*.e2e-spec.ts` through HTTP. It runs everything inside the `nestjs-api` container with `--runInBand` and already tests mail against a real Mailpit (`src/test/mailpit.ts`). The decision is how much of the new infrastructure runs for real and how it is isolated and fed. Depends on TD-01, TD-04, TD-07.

**Options:**

### Option A: Real Compose services at integration/e2e, mocks only at the unit layer
- **Unit:** mock the S3 client, queue producer and `execFile` boundary (part math, size validation, status guards, ID retry, ffprobe JSON → DTO mapping).
- **Integration:** real MinIO (multipart create/list/complete/abort, presign + actual `fetch` PUT/GET), real queue on the real DB (add with duplicate `jobId` is a no-op; processor runs and transitions status), real ffprobe/ffmpeg on fixtures.
- **E2E:** HTTP initiate, then `PUT` parts to the presigned URLs, then `complete`, with a `WorkerModule` application context started **in-process** inside the e2e suite, polling until `ready`. Also covers the corrupt-file path to `failed`.
- **Isolation:** dedicated test bucket, cleanup by prefix, queue obliterated between suites. Inside the container `S3_PUBLIC_ENDPOINT=http://minio:9000` (TD-04).
- **Pros:** Exercises exactly the failure modes of this phase: SigV4 host mismatch, missing `ETag` exposure, 5 MiB part minimum, `jobId` semantics, real ffprobe output. Same pattern as the existing Mailpit tests. No new tooling.
- **Cons:** Slower suites, and e2e must poll with a timeout. The dev image must contain FFmpeg (TD-07). Tests depend on MinIO being up (same as the DB today).

### Option B: Testcontainers per suite
- Each suite starts its own MinIO/Postgres/(Redis) containers programmatically.
- **Pros:** Strong isolation per suite. Parallel-friendly.
- **Cons:** Tests already run **inside** a container. Testcontainers would need the Docker socket mounted into `nestjs-api` (privilege + complexity) and would duplicate the Compose topology the project standardizes on. Slow container start per suite.

### Option C: Mock storage and queue even in integration (`aws-sdk-client-mock`, in-memory queue), real FFmpeg only
- **Pros:** Fast, no service dependencies beyond the DB.
- **Cons:** Mocks the parts that can run locally, against the project's testing stance. It would not catch presign host/signature errors, CORS/`ETag` issues, multipart size rules, or queue retry/dedup behavior, which are the riskiest parts of this phase.

**Recommendation:** **Option A (real Compose services at integration/e2e, unit-level mocks only)**. It continues the project's established "real dependency at integration" pattern (Postgres, Mailpit) and is the only option that tests the contract details where this phase is likely to break.
- **Fixtures:** commit a tiny **~2s, 320×240 H.264/AAC MP4 with `+faststart`** (tens of KB), generated by a documented `ffmpeg -f lavfi -i testsrc…` command so it is reproducible. Commit a **non-video file** with a `.mp4` name for the failure path.
- **Multipart tests:** use generated in-memory buffers just above 5 MiB (with `UPLOAD_PART_SIZE_BYTES` lowered to the 5 MiB floor), so at least two parts plus a tail are exercised without large files. The 10 GiB ceiling and the ≤10,000-part math are unit-tested, not uploaded.
- **Worker in e2e:** run in-process (Option A of TD-07 makes this a module import), so e2e stays deterministic and does not depend on the `video-worker` container's lifecycle.

**Decision:** A (Real Compose services at integration/e2e, mocks only at the unit layer), with an adjustment

**Note:** Adjusted from the Recommendation. The e2e suite exercises the **real `video-worker` Compose service** (current code via bind-mount volume + watch mode), not an in-process `WorkerModule`. This avoids two consumers competing for the same queue/database, and meets "fila, worker e storage exercitados pelos testes". Integration tests of the processor either invoke it directly (without consuming the queue) or use a queue prefix reserved for tests.

---

## TD-13: Accepted Video Input Policy (Containers and Codecs)

**Scope:** Backend

**Capability:** Transversal — covers: "Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance", "Processamento automático do vídeo após upload (extração de duração e metadados)"

**Context:** No Phase 03 bullet asks for transcoding or codec normalization, and TD-10 already plays the original file over HTTP Range, recording that this works "for browser-playable files". TD-11 only fails inputs FFmpeg cannot parse or that have no video stream. So a file FFmpeg reads but browsers cannot play would reach `ready` and then not stream. Per MDN, MP4 and WebM are the containers all browsers support, and MP4 + H.264 + AAC is the "broadly-supported combination". VP8/VP9 are supported in all major browsers and AV1 almost everywhere. HEVC/H.265 support is partial and platform-dependent. QuickTime/MOV plays only in some browsers, and Matroska/MKV is not a documented browser container. The decision is what the system accepts, where it checks, and what the user sees when an input is out of policy. Depends on TD-02 (initiate), TD-08 (ffprobe in the worker) and TD-11 (`failed` + `UnrecoverableError`).

**Options:**

### Option A: Declared content-type/extension allowlist at initiate only
- `initiate` (TD-02) requires a declared `contentType` and filename, and rejects anything outside an allowlist (e.g., `video/mp4`, `video/webm`) with a domain error. The worker keeps TD-11's current behavior: it fails only unparseable inputs or inputs with no video stream.
- **Pros:** Immediate feedback before any byte is uploaded. Trivial to implement and test (DTO validation). No worker change.
- **Cons:** The client declares the type, so the check is not trustworthy: a renamed file or a mislabeled type passes. It checks the container label, not the codec, so an MP4 with HEVC passes and then does not play. Users get "ready but unplayable" videos for exactly the cases that matter.

### Option B: Worker-side `ffprobe` allowlist of container + codecs, with a coarse `video/*` check at initiate
- `initiate` accepts any declared `video/*` type (cheap UX filter only). After `ffprobe` (TD-08), the worker checks the real container and codecs against an allowlist: MP4 or WebM container, video H.264 / VP8 / VP9 / AV1, audio AAC / MP3 / Opus / Vorbis or no audio. An out-of-policy input throws `UnrecoverableError` and ends `failed` with a stored reason (e.g., `unsupported_format`, TD-11), with no retries.
- **Pros:** The check uses the actual stream data, not a client label, so `ready` really means "plays in a browser". Reuses the ffprobe call the worker already makes, so there is no extra I/O or new dependency. The allowlist is one typed constant that is easy to unit-test, plus a fixture integration test (a non-allowlisted file, TD-12).
- **Cons:** The user only learns about an unsupported file after the whole upload (up to 10GB). Telling MP4 from MOV needs the brand tag, because ffprobe's `format_name` (`mov,mp4,m4a,3gp,3g2,mj2`) is shared. The allowlist needs maintenance if browser support changes (e.g., HEVC).

### Option C: Accept any input FFmpeg can parse and document the limitation
- No new check. Anything with a parseable video stream reaches `ready`. Non-browser-playable files are a documented known limitation, as TD-10 already records.
- **Pros:** Zero extra work. Meets the bullets literally: upload, processing, duration and metadata, and thumbnail all work for every parseable file.
- **Cons:** "Streaming funcionando" fails silently for HEVC, MKV, AVI and similar files: they show as `ready` and the player errors. The failure surfaces at playback in later phases instead of at processing time.

### Option D: Light remux to a browser container (`-c copy -movflags +faststart`)
- For compatible codecs inside an unsupported container (e.g., H.264 in MKV) or an MP4 without faststart, the worker remuxes into MP4 without re-encoding and stores the result as the playback object.
- **Pros:** More uploads become playable without transcoding cost. Faststart puts the `moov` index first, so playback starts faster.
- **Cons:** Remuxing reads and rewrites the whole file (up to 10GB) through the worker, against TD-08's "no full download" design. It doubles storage or needs an extra object and key (TD-05). It still does not help incompatible codecs (HEVC needs a transcode). It adds a processing step that no bullet asks for.

**Recommendation:** **Option B (worker-side `ffprobe` allowlist + coarse `video/*` check at initiate)**. It is the only option that makes `ready` mean "plays in a browser" using data the worker already reads, with no new dependency and no extra I/O. That keeps TD-10's playback-by-original design honest instead of documenting a silent failure. **C is the minimal option that still meets the bullets literally**: pick it if the team accepts "ready but may not play" as a known limitation. A is only a UX pre-filter, and B already includes it in coarse form. D solves a problem no bullet raises, and it costs a full read and rewrite per upload. The exact allowlist values and the MP4/MOV brand check are details for planning.

**Decision:** B (Worker-side `ffprobe` allowlist + coarse `video/*` check at initiate)

**Note:** The plan defines container detection in a simple, testable way: ffprobe groups mp4/mov and matroska/webm under one `format_name`, so tell them apart via `major_brand` (MP4) and `doctype` (WebM). The allowlist is a single typed constant. Rejection only after the full upload is accepted, because the `video/*` filter at initiate already blocks the obvious cases.

---

## TD-14: S3 Client Library for API and Worker

**Scope:** Backend

**Capability:** Serviço de armazenamento de arquivos (vídeos e thumbnails)

**Context:** TD-02, TD-04 and TD-10 need a client that runs against MinIO locally (custom `endpoint` + path-style) and AWS S3 in production with the same code. It must cover `CreateMultipartUpload`, `ListParts` (paged), `CompleteMultipartUpload` and `AbortMultipartUpload` on the server, plus presigned `UploadPart` and presigned `GetObject` with `response-content-disposition`. TD-04 also requires two client instances (internal and public endpoint), because SigV4 signs the Host header. The worker uses the same library for the internal presigned `GetObject` (TD-08) and for `PutObject` of the thumbnail. Current npm state (checked 2026-12-17): `@aws-sdk/client-s3` and `@aws-sdk/s3-request-presigner` 3.1193.0 (`engines: node >=20`, Apache-2.0, published daily). `minio` 8.0.7 (Feb 2026; `node ^16 || ^18 || >=20`; repo `minio/minio-js` still active even though the MinIO server repo is archived). `aws4fetch` 1.0.20 (Aug 2024).

**Options:**

### Option A: AWS SDK for JavaScript v3 (`@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner`)
- An `S3Client` built from `registerAs` config with `endpoint`, `region`, `forcePathStyle` and credentials (TD-04), one instance per endpoint. Commands: `CreateMultipartUploadCommand`, `paginateListParts` (pages via `PartNumberMarker` → `NextPartNumberMarker`), `CompleteMultipartUploadCommand`, `AbortMultipartUploadCommand`, `PutObjectCommand`. Presigning: `getSignedUrl(client, new UploadPartCommand({ UploadId, PartNumber, ... }), { expiresIn })` and `getSignedUrl(client, new GetObjectCommand({ ..., ResponseContentDisposition }), { expiresIn })`.
- **Pros:** The official AWS client, so production S3 behavior is first-party. Every operation this phase needs is a typed public command, including a built-in `ListParts` paginator. `endpoint` + `forcePathStyle` are documented for S3-compatible services. Modular packages. Very active maintenance. Works the same in API and worker. `aws-sdk-client-mock` exists for unit tests if needed (TD-12 keeps real services at integration).
- **Cons:** Larger dependency tree (Smithy runtime). Since the flexible-checksums change, the default `requestChecksumCalculation: WHEN_SUPPORTED` adds CRC32 checksum parameters to requests. For browser-uploaded presigned parts and for S3-compatible servers, the plan should set `requestChecksumCalculation` / `responseChecksumValidation` to `WHEN_REQUIRED` (aws-sdk-js-v3 issue #6810) and cover it with a MinIO integration test.

### Option B: MinIO JavaScript client (`minio` 8.x)
- `new Client({ endPoint, port, useSSL, accessKey, secretKey, pathStyle })`. `presignedGetObject(bucket, key, expiry, { 'response-content-disposition': ... })` covers TD-10. `presignedUrl('PUT', bucket, key, expiry, { uploadId, partNumber })` can presign a part through generic query parameters.
- **Pros:** Small, single-package client with a simple API. Native fit for MinIO locally, and it also speaks to AWS S3. `presignedGetObject` supports `response-content-disposition` directly.
- **Cons:** The low-level multipart calls this design depends on are **not public API**: `initiateNewMultipartUpload` is marked `@internal` and `listParts` is `protected`, because the library hides multipart behind `putObject`. Server-driven multipart (TD-02) would rely on internals or subclassing. Presigning `UploadPart` through generic `reqParams` is undocumented for that purpose. The vendor's server is archived (TD-06 risk flag), so the client's long-term direction is less certain than AWS's, even though the repo is still active.

### Option C: Raw SigV4 signing over `fetch` (`aws4fetch`)
- `AwsClient` signs `fetch` requests and can produce presigned URLs (`signQuery`). The app builds each S3 REST call itself (`POST ?uploads`, `GET ?uploadId=` for ListParts with XML parsing, `POST ?uploadId=` with the CompleteMultipartUpload XML body, `DELETE ?uploadId=`).
- **Pros:** Tiny, with no dependency tree. Full control over every request.
- **Cons:** We own S3 REST details: XML request bodies and parsing, `ListParts` pagination, error mapping, and response-header overrides. It has no typed commands. It is less maintained (last release 2024) and aimed at edge runtimes rather than Node services. Much more custom code to test for no benefit at this scale.

**Recommendation:** **Option A (AWS SDK v3: `@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner`)**. It is the only option where every operation TD-02, TD-04 and TD-10 need is a public, typed, documented API. It targets production S3 first-party and runs against MinIO through `endpoint` + `forcePathStyle`. B is a workable choice only for the simple parts (presigned GET), and its multipart primitives are internal. C rebuilds an SDK by hand. For planning: pin both packages to the same exact version, set the two checksum options to `WHEN_REQUIRED`, and keep presigning on the public-endpoint client and I/O on the internal one (TD-04).

**Decision:** A (AWS SDK v3: `@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner`)

**Note:** Set the SDK's automatic checksums to `WHEN_REQUIRED` (`requestChecksumCalculation` / `responseChecksumValidation`) for browser-uploaded parts and MinIO compatibility (aws-sdk-js-v3 issue #6810), covered by an integration test against the real MinIO.

**Libraries:** @aws-sdk/client-s3, @aws-sdk/s3-request-presigner

---

## Decisions Summary

| ID | Scope | Decision | Recommendation | Choice |
|----|-------|----------|---------------|--------|
| TD-01 | Backend | Background job queue technology | **B** — BullMQ on PostgreSQL (`@nestjs/bullmq` + `backendFactory`); pg-boss (C) near-equivalent conservative alternative | A (BullMQ on Redis/Valkey) |
| TD-02 | Cross-layer | Resumable large-file upload protocol | **A** — S3 multipart + per-part presigned URLs (16 MiB parts, ≤640 parts, `ListParts` resume, abort + lifecycle) | A (S3 multipart + per-part presigned URLs) |
| TD-03 | Cross-layer | Upload-completion signal and processing trigger | **A** — client-driven `complete` endpoint (API completes multipart, validates, enqueues idempotently) | A (Client-driven `complete` endpoint) |
| TD-04 | Backend | Object-storage endpoints and env-key contract | **A** — internal `S3_ENDPOINT` for I/O + `S3_PUBLIC_ENDPOINT` presign-only client; `S3_*` / `UPLOAD_*` / `PLAYBACK_*` keys | A (Internal + public endpoints; `S3_*` / `UPLOAD_*` / `PLAYBACK_*` + `REDIS_*` keys) |
| TD-05 | Backend | Bucket and object-key layout and access policy | **A** — single private bucket, `videos/{uuid}/…` keys, presigned everything | A (Single private bucket, UUID-keyed prefixes) |
| TD-06 | Repo-wide | Local MinIO image source and pin | **A** — `cgr.dev/chainguard/minio` pinned by digest (official `minio/minio` image gone from Docker Hub; repo archived) | A (`cgr.dev/chainguard/minio` pinned by digest + healthcheck defined in plan) |
| TD-07 | Backend | Video worker runtime topology and FFmpeg image | **A** — same codebase, `src/worker.ts` entrypoint, separate `video-worker` Compose service, Debian `ffmpeg` in shared image | A (Same codebase, second entrypoint, `video-worker` service) |
| TD-08 | Backend | Media probing and thumbnail invocation | **A** — direct `execFile` of ffprobe/ffmpeg over an internal presigned URL (`fluent-ffmpeg` deprecated/archived) | A (Direct `execFile` of ffprobe/ffmpeg over internal presigned URL) |
| TD-09 | Cross-layer | Unique public video identifier | **A** — 11-char base64url from 64 random bits (`node:crypto`), unique index + bounded retry | A (11-char base64url via `node:crypto`) |
| TD-10 | Cross-layer | Streaming and download delivery | **A** — presigned GET: Range/206 progressive playback + `response-content-disposition` download; HLS not required | A (Presigned GET: Range playback + `Content-Disposition` download) |
| TD-11 | Backend | Video status lifecycle, retry policy, abandoned uploads | **B** — orthogonal `status` (draft) + `processingStatus`; 3 attempts exp. backoff, `UnrecoverableError`, 24h sweep | A (Single `status` enum: `draft → processing → ready \| failed`) |
| TD-12 | Backend | Test strategy for storage, queue and worker | **A** — real Compose services at integration/e2e, unit mocks only, tiny committed fixtures, in-process worker in e2e | A (Real Compose services; e2e uses the real `video-worker` service) |
| TD-13 | Backend | Accepted video input policy (containers and codecs) | **B** — worker-side `ffprobe` allowlist (MP4/WebM; H.264/VP8/VP9/AV1; AAC/MP3/Opus/Vorbis) → `failed` via `UnrecoverableError`, plus coarse `video/*` check at initiate; C (accept all, document) is the minimal literal alternative | B (Worker-side `ffprobe` allowlist + coarse `video/*` check at initiate) |
| TD-14 | Backend | S3 client library for API and worker | **A** — AWS SDK v3 (`@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner`), checksums `WHEN_REQUIRED`; `minio` multipart primitives are internal | A (AWS SDK v3: `@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner`) |

---

## Out-of-scope notes (separate tasks, not acted on here)

- **Node 25 runtime:** `Dockerfile.dev` pins `node:25.6.0-slim`, an odd-numbered (non-LTS) line. Worth a separate task to move to an LTS line. This also affects engine ranges such as `nanoid@6`'s.
- **`DB_HOST` Joi default is `localhost`** (`src/config/env.validation.ts`), which conflicts with the root `CLAUDE.md` Docker networking rule. New `S3_*` keys must not repeat this. Fixing `DB_HOST` is a separate change.
- **MinIO upstream archived:** see the TD-06 risk flag. Revisiting "MinIO locally" would be a separate ad-hoc research.

## Sources (primary, consulted 2026-12-17)

- AWS S3 multipart upload limits: https://docs.aws.amazon.com/AmazonS3/latest/userguide/qfacts.html
- AWS S3 lifecycle rule for incomplete multipart uploads: https://docs.aws.amazon.com/AmazonS3/latest/userguide/mpu-abort-incomplete-mpu-lifecycle-config.html
- AWS SDK for JavaScript v3 (`@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner` 3.1192.x; presigner `UNSIGNED-PAYLOAD`, `GetObject` `Range` / `response-content-disposition`): https://github.com/aws/aws-sdk-js-v3 (via context7)
- BullMQ docs (retries, `UnrecoverableError`, job IDs, job schedulers, PostgreSQL backend): https://docs.bullmq.io/guide/postgresql · https://docs.bullmq.io/guide/retrying-failing-jobs · https://docs.bullmq.io/guide/jobs/job-ids · https://docs.bullmq.io/patterns/stop-retrying-jobs
- BullMQ v6 release (PostgreSQL backend): https://github.com/taskforcesh/bullmq/releases/tag/v6.0.0 · https://bullmq.io/news/260927/bullmq-v6-postgresql/
- `@nestjs/bullmq` (`backendFactory`, `WorkerHost`): https://github.com/nestjs/bull (via context7); npm metadata for 12.0.2
- pg-boss 12.x (requirements, queue policies, retry options): https://github.com/timgit/pg-boss (via context7)
- tus-node-server (`@tus/s3-store` options, expiration): https://github.com/tus/tus-node-server (via context7)
- MinIO docs (bucket notifications, `MINIO_API_CORS_ALLOW_ORIGIN`, `MINIO_API_STALE_UPLOADS_EXPIRY`, unsupported S3 APIs incl. BucketCORS): https://github.com/minio/minio/tree/master/docs (via context7)
- MinIO image/registry status: Docker Hub API `hub.docker.com/v2/repositories/minio/minio/` (404), GitHub API `api.github.com/repos/minio/minio` (`archived: true`), Docker Hub `bitnamilegacy/minio` tags, Chainguard registry `cgr.dev/v2/chainguard/minio` (tags + manifest digest + config labels)
- Secondary context on the MinIO distribution change: https://www.chainguard.dev/unchained/secure-and-free-minio-chainguard-containers · https://github.com/milvus-io/milvus/issues/53430 · https://vegardit.com/en/blog/minio-alternatives/
- `fluent-ffmpeg` deprecation: https://www.npmjs.com/package/fluent-ffmpeg (npm `deprecated` field: "Package no longer supported")
- Debian `ffmpeg` versions (trixie 7.1.x): https://sources.debian.org/src/ffmpeg/
- Docker Hub tags for `redis`, `valkey/valkey`, `rabbitmq` (current 8.x / 9.x / 4.x lines)
- AWS SDK v3 `forcePathStyle`/custom endpoint, `getSignedUrl`, `paginateListParts`, flexible-checksum config (`requestChecksumCalculation` / `responseChecksumValidation`): https://github.com/aws/aws-sdk-js-v3 (via context7) · https://github.com/aws/aws-sdk-js-v3/issues/6810
- MinIO JS client 8.x (`presignedUrl`, `presignedGetObject` response overrides, `initiateNewMultipartUpload` `@internal`, `listParts` `protected`): https://github.com/minio/minio-js (via context7)
- npm registry metadata for `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner` (3.1193.0), `minio` (8.0.7), `aws4fetch` (1.0.20); GitHub API repo status for `minio/minio-js`, `aws/aws-sdk-js-v3`, `mhart/aws4fetch` (consulted 2026-12-17)
- MDN media container and video codec guides (browser support for MP4/WebM, H.264/VP8/VP9/AV1, HEVC): https://developer.mozilla.org/en-US/docs/Web/Media/Guides/Formats/Containers · https://developer.mozilla.org/en-US/docs/Web/Media/Guides/Formats/Video_codecs
