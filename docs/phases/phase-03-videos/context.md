---
kind: phase
name: phase-03-videos
sources_mtime:
  docs/project-plan.md: "2026-12-16T23:07:58-05:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-17T23:03:39-05:00"
  docs/decisions/technical-decisions-openapi-docs-nestjs.md: "2026-12-16T23:07:58-05:00"
  docs/phases/phase-01-configuracao-base/context.md: "2026-12-16T23:07:58-05:00"
  docs/phases/phase-02-auth/context.md: "2026-12-16T23:07:58-05:00"
  docs/phases/phase-02-auth-frontend/context.md: "2026-12-16T23:07:58-05:00"
  .claude/skills/testing-guide-nestjs-project/SKILL.md: "2026-12-16T23:07:57-05:00"
---

# phase-03-videos — Context

## Scope

**Phase name:** Upload e Processamento de Vídeos
**Capabilities** (literal, `docs/project-plan.md`):

- Serviço de armazenamento de arquivos (vídeos e thumbnails)
- Serviço de processamento em segundo plano (filas)
- Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance
- Pré-cadastro automático do vídeo como rascunho ao iniciar o upload
- Processamento automático do vídeo após upload (extração de duração e metadados)
- Geração automática de thumbnail a partir de um frame do vídeo
- URL única por vídeo, sem conflito com outros vídeos
- Reprodução via streaming (sem necessidade de download completo)
- Download do vídeo pelo usuário

**Out of scope:** _Not specified._
**Deliverables:** upload de até 10GB funcional, processamento automático do vídeo, streaming funcionando, URLs únicas geradas.
**Affected subprojects:** _None explicitly named in the phase body._
**Deferred subprojects:** _None._
**Sequencing notes:** "> Depende de: Fase 01, Fase 02". Phase summary line: "Upload de arquivos grandes sem travar o sistema, processamento automático do vídeo e geração de URL única."

**Neighbors (for boundary detection only):**

- **Phase 02:** Cadastro, Login e Gerenciamento de Conta. "> Depende de: Fase 01"
- **Phase 04:** Gerenciamento de Vídeos e Canal. "> Depende de: Fase 02, Fase 03"

## Decisions Index

| Ref | Source | Scope | Topic | Status | Decision | Libraries |
|-----|--------|-------|-------|--------|----------|-----------|
| phase-03-videos/TD-01 | phase | Backend | Background Job Queue Technology | decided | A (BullMQ on Redis/Valkey) | bullmq, @nestjs/bullmq, ioredis |
|     └─ Last revision: 2026-12-17 — `ioredis` 5.11.1 added as the Redis client (optional peer of `bullmq` 6, `>=5.0.0`). Rationa… | | | | | | |
| phase-03-videos/TD-02 | phase | Cross-layer | Resumable Large-File Upload Protocol (≤10GB, bytes never…) | decided | A (S3 multipart upload, per-part presigned URLs) | @aws-sdk/client-s3, @aws-sdk/s3-request-presigner |
|     └─ Last revision: 2026-12-17 — Phase 03 delivery boundary (AMB-2): backend only (NestJS API + video worker + Compose s… | | | | | | |
| phase-03-videos/TD-03 | phase | Cross-layer | Upload-Completion Signal and Processing Trigger | decided | A (client-driven `complete` endpoint) | — |
| phase-03-videos/TD-04 | phase | Backend | Object-Storage Endpoints (Internal vs Public) and Env-Key… | decided | A (two endpoints, two S3 clients; `REDIS_*` added to env contract) | @aws-sdk/client-s3, @aws-sdk/s3-request-presigner |
| phase-03-videos/TD-05 | phase | Backend | Bucket and Object-Key Layout and Access Policy | decided | A (single private bucket, per-video prefix by internal UUID) | — |
| phase-03-videos/TD-06 | phase | Repo-wide | Local MinIO Image Source and Pin | decided | A (Chainguard image pinned by digest) | — |
| phase-03-videos/TD-07 | phase | Backend | Video Worker Runtime Topology and FFmpeg-Capable Image | decided | A (same codebase/image, second entrypoint + Compose service) | — |
| phase-03-videos/TD-08 | phase | Backend | Media Probing and Thumbnail Extraction: Invocation Strategy | decided | A (direct `child_process` ffprobe/ffmpeg via internal presigned URL) | — |
| phase-03-videos/TD-09 | phase | Cross-layer | Unique Public Video Identifier (URL Strategy) | decided | A (random 64-bit base64url 11-char ID via `node:crypto`) | — |
| phase-03-videos/TD-10 | phase | Cross-layer | Streaming and Download Delivery | decided | A (presigned GetObject: Range playback, download via content-disposition) | @aws-sdk/client-s3, @aws-sdk/s3-request-presigner |
|     └─ Last revision: 2026-12-17 — Phase 03 access rule for playback/download URLs (AMB-1): owner only. The request is aut… | | | | | | |
| phase-03-videos/TD-11 | phase | Backend | Video Status Lifecycle, Retry Policy and Abandoned Uploads | decided | A (linear `status` enum: draft → processing → ready \| failed) | — |
| phase-03-videos/TD-12 | phase | Backend | Test Strategy for Storage, Queue and Worker | decided | A (real Compose services at integration/e2e, mocks at unit), with an adjustment | — |
| phase-03-videos/TD-13 | phase | Backend | Accepted Video Input Policy (Containers and Codecs) | decided | B (worker-side ffprobe allowlist + coarse `video/*` check at initiate) | — |
| phase-03-videos/TD-14 | phase | Backend | S3 Client Library for API and Worker | decided | A (AWS SDK v3: client-s3 + s3-request-presigner) | @aws-sdk/client-s3, @aws-sdk/s3-request-presigner |

_Source files:_

- phase-03-videos — `docs/decisions/technical-decisions-phase-03-videos.md` (scope_type: phase, related_phases: [3])

## Capability Coverage

| Capability (from project-plan.md) | Covered by |
|-----------------------------------|------------|
| Serviço de armazenamento de arquivos (vídeos e thumbnails) | phase-03-videos/TD-04, phase-03-videos/TD-05, phase-03-videos/TD-06, phase-03-videos/TD-12, phase-03-videos/TD-14 |
| Serviço de processamento em segundo plano (filas) | phase-03-videos/TD-01, phase-03-videos/TD-07, phase-03-videos/TD-12 |
| Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance | phase-03-videos/TD-02, phase-03-videos/TD-03, phase-03-videos/TD-11, phase-03-videos/TD-12, phase-03-videos/TD-13 |
| Pré-cadastro automático do vídeo como rascunho ao iniciar o upload | phase-03-videos/TD-11 |
| Processamento automático do vídeo após upload (extração de duração e metadados) | phase-03-videos/TD-03, phase-03-videos/TD-07, phase-03-videos/TD-08, phase-03-videos/TD-11, phase-03-videos/TD-12, phase-03-videos/TD-13 |
| Geração automática de thumbnail a partir de um frame do vídeo | phase-03-videos/TD-05, phase-03-videos/TD-07, phase-03-videos/TD-08, phase-03-videos/TD-12 |
| URL única por vídeo, sem conflito com outros vídeos | phase-03-videos/TD-09 |
| Reprodução via streaming (sem necessidade de download completo) | phase-03-videos/TD-10 |
| Download do vídeo pelo usuário | phase-03-videos/TD-10 |

## Decisions Detail

### phase-03-videos/TD-01

**Recommendation:** The volume (one job per upload plus one periodic sweep) does not justify a new stateful service, and Postgres 17 is already in Compose and in the production plan. B keeps the official `@nestjs/bullmq` integration (`@Processor`/`WorkerHost`, DI, `registerQueue`) and every reliability primitive this phase needs (`attempts` + exponential `backoff`, `UnrecoverableError`, idempotent `jobId`, stalled-job recovery, job schedulers). It also leaves a no-code-change exit to Redis (Option A) if load ever requires it. What is lost: maturity. The Postgres backend is under six months old. **Option C (pg-boss) is close to equivalent** in capability and is the conservative pick if the team does not want to depend on a backend this new. Then the cost is a small custom Nest provider instead of an official module. A and D add a service for no benefit at this scale. If B is chosen, pin an exact `bullmq` minor and run `runMigrations()` explicitly (not `migrate: true` at runtime) so schema changes are deliberate.
**Decision:** A (BullMQ on Redis/Valkey)
**Note:** Decision deliberately diverged from the Recommendation (B). The challenge statement requires real object-storage, queue and worker services running in Compose ("Não ter fila, worker e storage reais subindo no Compose" is an automatic fail). A dedicated queue service makes that explicit, and BullMQ's PostgreSQL backend is under six months old. Use `valkey/valkey` (BSD license) started with `maxmemory-policy noeviction`, as BullMQ requires. The queue env keys are added to the TD-04 contract.
**Libraries:** bullmq, @nestjs/bullmq, ioredis

**Revisions:**
- 2026-12-17 — `@nestjs/bullmq` pinned to 11.0.5 instead of 12.0.2, with `bullmq` 6.7.15 (11.0.5 peers accept `bullmq` ^6 and `@nestjs/common` ^11). Rationale: 12.x is ESM-only and the project's Jest/ts-jest setup is CommonJS.
- 2026-12-17 — `ioredis` 5.11.1 added as the Redis client (optional peer of `bullmq` 6, `>=5.0.0`). Rationale: `ioredis` 6.x conflicts with the `ioredis` peer `^5.0.4` of `typeorm` 0.3.28 (npm ERESOLVE); 5.11.1 satisfies both.

### phase-03-videos/TD-02

**Recommendation:** It is the only option that meets 10GB, resumability and "bytes never touch the API" with no new service. Parameters to carry into planning:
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

### phase-03-videos/TD-03

**Recommendation:** With multipart, the completion call is a mandatory step that the API owns. Making it also the processing trigger needs no new infrastructure, works the same on MinIO and S3, and gives synchronous validation feedback. The failure windows (client gone before `complete`, crash between commit and enqueue) are closed by the idempotent `jobId` and the periodic sweep in TD-11, not by a second eventing system. B only adds value when the API is not the one completing uploads, which is not the case here.
**Decision:** A (Client-driven `complete` endpoint)
**Libraries:** —

### phase-03-videos/TD-04

**Recommendation:** It is the only option that keeps signatures valid without host-machine edits or an extra service, and it collapses naturally in production (both unset → AWS). Proposed canonical keys (Joi → `storage` namespace via `registerAs` → `.env.example` → `compose.yaml`):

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

### phase-03-videos/TD-05

**Recommendation:** Phase 03 only has to store and serve, and A does that with one policy and no public surface, which the unlisted/draft semantics of later phases depend on. Thumbnail caching for listing grids is a Phase 07 concern. If it becomes material, B or C can be added then without moving originals. **B and C are roughly equivalent to each other**; the trade-off against A is caching vs exposure. Bucket creation: dev/test bootstrap creates the bucket idempotently (e.g., on API start when `NODE_ENV !== 'production'`). In production, infrastructure provisions it together with the CORS rule (TD-02) and the `AbortIncompleteMultipartUpload` lifecycle rule.
**Decision:** A (Single private bucket, per-video prefix keyed by the internal UUID)
**Libraries:** —

### phase-03-videos/TD-06

**Recommendation:** It is the only maintained, anonymously pullable build today, and the digest pin gives the reproducibility a version tag would. Production is S3, so the image only has to be a faithful local S3 for dev/test. Record the digest and observation date in `compose.yaml`. **Risk flag (out of this phase's scope, not reopened here):** upstream MinIO is archived. If Chainguard stops publishing, the constraint "MinIO locally" itself should be revisited in a separate ad-hoc research (S3-compatible alternatives). TD-04's env contract is storage-agnostic and would survive that switch.
**Decision:** A (Chainguard image pinned by digest)
**Note:** The plan must define the `minio` service healthcheck, because the distroless image has no shell. One option is to also pin the digest of the `latest-dev` variant (which has a shell). The goal is that API and worker can use `depends_on` with `condition: service_healthy`.
**Libraries:** —

### phase-03-videos/TD-07

**Recommendation:** It matches the diagram's separate container while reusing the domain code the worker must agree with (entity, status transitions, storage keys). It also keeps one DoD pipeline. Installing Debian's `ffmpeg` package in the shared dev image is what makes TD-12's "run it for real" tests possible inside the existing `nestjs-api` container. Splitting production images into multi-stage targets is a Phase 07 deploy concern. BullMQ's in-API sandboxed processors (child processes) were not considered: they keep FFmpeg in the API container, against the diagram.
**Decision:** A (Same codebase and image, second entrypoint and Compose service)
**Libraries:** —

### phase-03-videos/TD-08

**Recommendation:** The phase needs two well-defined commands. A maintained wrapper adds nothing, and the most common one (B) is deprecated and archived. Reading over HTTP Range avoids moving 10GB per job. C is the fallback if HTTP input proves flaky for some containers, and it only changes the input argument, not the design. The thumbnail frame time (e.g., `min(1s, duration/2)`, or a percentage of duration) is an implementation detail for planning.
**Decision:** A (Direct `child_process` of `ffprobe`/`ffmpeg`, reading from an internal presigned URL)
**Libraries:** —

### phase-03-videos/TD-09

**Recommendation:** It is the only option that is short, immutable, available at draft creation and unguessable, which the unlisted feature later depends on. `nanoid` would give the same result with a dependency. Note that `nanoid@6` declares `engines: ^22 || ^24 || >=26` and excludes the container's Node 25.6, so `node:crypto` is the simpler fit. On collision: the insert fails on the unique index, a new ID is generated, and the insert retries. After N failures the request returns a domain error. No pre-check `SELECT`.
**Decision:** A (Random short ID: 64-bit random, base64url, 11 chars, generated with `node:crypto`)
**Libraries:** —

### phase-03-videos/TD-10

**Recommendation:** HTTP Range plus `206` from object storage meets "reprodução via streaming sem necessidade de download completo" for browser-playable files, with no new processing and no bytes through NestJS or Next.js. Download is the same primitive with a signed header override. **HLS is not necessary for this phase's bullets**: adopt it only if a later requirement asks for adaptive bitrate or codec normalization. Who may request a URL (owner vs public vs unlisted) is governed by the visibility rules of Phases 04/05. This phase defines the mechanism and limits issuance to videos whose processing is `ready`.
**Decision:** A (Presigned `GetObject` URLs: progressive playback via HTTP Range, download via `response-content-disposition`)
**Libraries:** @aws-sdk/client-s3, @aws-sdk/s3-request-presigner

**Revisions:**
- 2026-12-17 — Phase 03 access rule for playback/download URLs (AMB-1): owner only. The request is authenticated by the inherited global JWT guard (`phase-02-auth/TD-02`) and checked for ownership (the video belongs to the user's channel). A non-owner gets a domain error mapped to 404, so existence is not revealed; no token → 401. URLs are issued only for videos with `status = ready`. Phases 04/05 widen access according to visibility (public/unlisted). Rationale: Phase 03 has no publication field, so every `ready` video is still unpublished and must not be reachable by anyone but its owner.

### phase-03-videos/TD-11

**Recommendation:** It meets Phase 03's "pré-cadastro como rascunho" literally and leaves Phase 04's draft → published flow free of processing states. Policies to carry into planning (they apply to either option):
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
**Libraries:** —

### phase-03-videos/TD-12

**Recommendation:** It continues the project's established "real dependency at integration" pattern (Postgres, Mailpit) and is the only option that tests the contract details where this phase is likely to break.
- **Fixtures:** commit a tiny **~2s, 320×240 H.264/AAC MP4 with `+faststart`** (tens of KB), generated by a documented `ffmpeg -f lavfi -i testsrc…` command so it is reproducible. Commit a **non-video file** with a `.mp4` name for the failure path.
- **Multipart tests:** use generated in-memory buffers just above 5 MiB (with `UPLOAD_PART_SIZE_BYTES` lowered to the 5 MiB floor), so at least two parts plus a tail are exercised without large files. The 10 GiB ceiling and the ≤10,000-part math are unit-tested, not uploaded.
- **Worker in e2e:** run in-process (Option A of TD-07 makes this a module import), so e2e stays deterministic and does not depend on the `video-worker` container's lifecycle.
**Decision:** A (Real Compose services at integration/e2e, mocks only at the unit layer), with an adjustment
**Note:** Adjusted from the Recommendation. The e2e suite exercises the **real `video-worker` Compose service** (current code via bind-mount volume + watch mode), not an in-process `WorkerModule`. This avoids two consumers competing for the same queue/database, and meets "fila, worker e storage exercitados pelos testes". Integration tests of the processor either invoke it directly (without consuming the queue) or use a queue prefix reserved for tests.
**Libraries:** —

### phase-03-videos/TD-13

**Recommendation:** It is the only option that makes `ready` mean "plays in a browser" using data the worker already reads, with no new dependency and no extra I/O. That keeps TD-10's playback-by-original design honest instead of documenting a silent failure. **C is the minimal option that still meets the bullets literally**: pick it if the team accepts "ready but may not play" as a known limitation. A is only a UX pre-filter, and B already includes it in coarse form. D solves a problem no bullet raises, and it costs a full read and rewrite per upload. The exact allowlist values and the MP4/MOV brand check are details for planning.
**Decision:** B (Worker-side `ffprobe` allowlist + coarse `video/*` check at initiate)
**Note:** The plan defines container detection in a simple, testable way: ffprobe groups mp4/mov and matroska/webm under one `format_name`, so tell them apart via `major_brand` (MP4) and `doctype` (WebM). The allowlist is a single typed constant. Rejection only after the full upload is accepted, because the `video/*` filter at initiate already blocks the obvious cases.
**Libraries:** —

### phase-03-videos/TD-14

**Recommendation:** It is the only option where every operation TD-02, TD-04 and TD-10 need is a public, typed, documented API. It targets production S3 first-party and runs against MinIO through `endpoint` + `forcePathStyle`. B is a workable choice only for the simple parts (presigned GET), and its multipart primitives are internal. C rebuilds an SDK by hand. For planning: pin both packages to the same exact version, set the two checksum options to `WHEN_REQUIRED`, and keep presigning on the public-endpoint client and I/O on the internal one (TD-04).
**Decision:** A (AWS SDK v3: `@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner`)
**Note:** Set the SDK's automatic checksums to `WHEN_REQUIRED` (`requestChecksumCalculation` / `responseChecksumValidation`) for browser-uploaded parts and MinIO compatibility (aws-sdk-js-v3 issue #6810), covered by an integration test against the real MinIO.
**Libraries:** @aws-sdk/client-s3, @aws-sdk/s3-request-presigner

## Inherited Decisions Detail

### phase-01-configuracao-base/TD-01

**Recommendation:** Option A (@nestjs/config) — Official, core-team-maintained, guaranteed NestJS 11 compatibility. The `registerAs()` factory pattern solves the TypeORM CLI sharing problem: the factory function can be imported as a plain function by `data-source.ts` while also serving as a DI injection token inside NestJS. Building a custom module recreates solved functionality; third-party packages carry maintenance risk.
**Libraries:** `@nestjs/config@^4.x`

### phase-01-configuracao-base/TD-02

**Recommendation:** Option A (Joi) — First-class integration with `@nestjs/config` via `validationSchema`, requiring zero custom wiring. Handles string-to-number coercion natively. Using a different tool for env validation vs. request validation is reasonable — env config is validated once at startup, DTOs are validated per-request. Zod is elegant but adds a third validation paradigm to the project.
**Libraries:** `joi@^17.x`

### phase-01-configuracao-base/TD-03

**Recommendation:** Option B (Namespaced/grouped with registerAs) — The project roadmap explicitly calls for auth, email, and storage in upcoming phases. Namespaced configs provide clear file boundaries per domain, typed injection via `ConfigType<typeof databaseConfig>`, and natural scalability. The `registerAs()` factory is dual-purpose: DI token inside NestJS and plain importable function for `data-source.ts`. Initial files for Phase 01: `src/config/database.config.ts`, `src/config/app.config.ts`.
**Libraries:** —

### phase-01-configuracao-base/TD-04

**Recommendation:** Option A (Shared registerAs factory) — Natural outcome of choosing `@nestjs/config` with `registerAs`. The factory is already callable by design. `data-source.ts` imports it, calls `dotenv.config()`, then calls the factory. Zero duplication, minimal code, no extra abstraction.
**Libraries:** `dotenv` (transitive via `@nestjs/config`)

### phase-02-auth/TD-01

**Recommendation:** Argon2id — For a greenfield project in 2026, Argon2id is the OWASP-recommended choice. The native build dependency is a one-time Docker setup cost. The project has no legacy constraints favoring bcrypt. OWASP minimum: 19MiB memory, 2 iterations.
**Libraries:** `argon2@^0.41.x`

### phase-02-auth/TD-02

**Recommendation:** Option A (@nestjs/passport) — The project plan includes only email/password auth for now, but the plugin architecture costs little and future phases may add social login. Aligns with official NestJS docs, making onboarding and maintenance easier.
**Note:** Decision deliberately diverged from the Recommendation during implementation — custom guards were preferred over `@nestjs/passport` to keep the dependency surface smaller; social login is not on the near-term roadmap, so the plugin-architecture benefit did not justify the extra abstraction layer.
**Libraries:** `@nestjs/jwt@^11.0.0`

### phase-02-auth/TD-03

**Recommendation:** Option A (Refresh Token Rotation) — Provides the strongest security model with automatic theft detection. The DB write overhead is acceptable for a video platform (auth refresh is infrequent vs. video operations). PostgreSQL is already in the stack, so no new infrastructure needed. Race conditions can be mitigated with a short grace period for the old token.
**Libraries:** —

### phase-02-auth/TD-04

**Recommendation:** Option B (Random Opaque Tokens in DB) — Revocability is important: when a user requests a new password reset, previous tokens should be invalidated. The DB table is trivial to implement, and the tokens table can also serve future needs (e.g., API keys). Keeps email tokens decoupled from the JWT auth system.
**Libraries:** —

### phase-02-auth/TD-05

**Recommendation:** Option A (@nestjs-modules/mailer) — Best NestJS integration with minimal boilerplate. Supports SMTP (matching the architecture diagram), works with MailHog/Mailpit for local development without external dependencies, and scales to any SMTP provider in production. Template engine support (Handlebars) simplifies email formatting. No vendor lock-in.
**Libraries:** `@nestjs-modules/mailer@^2.x`, `handlebars@^4.x`

### phase-02-auth/TD-06

**Recommendation:** Option A (class-validator + class-transformer) — This is a backend-only project (no shared schemas with frontend), so Zod's single-source-of-truth advantage is less impactful. class-validator is the documented NestJS approach, and the project already uses decorators extensively (TypeORM entities, NestJS DI). Fewer integration surprises with NestJS 11.
**Libraries:** `class-validator@^0.14.x`, `class-transformer@^0.5.x`

### phase-02-auth/TD-07

**Recommendation:** Option A (Custom Domain Exception Filter) — Provides machine-readable error codes that the Next.js frontend can switch on, without the overhead of RFC 9457's URI-based type system. The project is single-consumer (first-party frontend), so a simple `{ statusCode, error, message }` format with domain codes balances clarity and simplicity. The custom filter cost is low — two small files.
**Libraries:** —

### phase-02-auth/TD-08

**Recommendation:** Option A (@nestjs/throttler) — Native NestJS integration is decisive: the guard system allows scoping rate limiting to `AuthModule` only via module-level `APP_GUARD`, with `@SkipThrottle()` for exemptions. The project is single-instance with no distributed requirements, so in-memory storage is sufficient. Using express-rate-limit would bypass NestJS's DI and guard lifecycle for no clear benefit.
**Libraries:** `@nestjs/throttler@^6.x`

### phase-02-auth/TD-09

**Recommendation:** Option B (Opaque) — Since DB lookup is mandatory (TD-03), JWT signature adds no security value. Opaque tokens are shorter, leak no data, and are simpler to generate.
**Note:** Decision deliberately diverged from the Recommendation — JWT was kept to reuse the access-token signing/verification infrastructure (`@nestjs/jwt`), trading token size and base64-readability for a single token format across the codebase.
**Libraries:** `@nestjs/jwt@^11.0.0`

### phase-02-auth/TD-10

**Recommendation:** Option A — The platform is a video sharing service with URL-based channel handles. A strict `[a-z0-9_]` allowlist is the simplest and most portable choice: no extra dependencies, no edge cases around hyphen positioning, and the `user_<random>` fallback provides a valid handle even for extreme email prefixes. Hyphens can always be added in a future iteration if user feedback justifies it.
**Libraries:** —

### phase-02-auth-frontend/TD-01

**Recommendation:** Three reasons. (1) **Architectural fit.** The strict-BFF model in `next-frontend-config-base/TD-03` already nominates the Route Handler as the only NestJS caller; cookie-based sessions are the natural match, and Auth.js's framework adds layers between the BFF and the cookie that buy nothing because the backend is the auth authority — Auth.js's value (DB adapters, OAuth providers, magic-link, `getServerSession` helpers) is mostly unused in this configuration. (2) **Smaller blast radius.** A ~50-LOC session helper is grep-friendly, debuggable, and test-friendly via the existing MSW+BFF integration test pattern; a misconfigured Auth.js callback is a longer fault-isolation loop. (3) **Compatibility with Next.js 16 / React 19.** Built-in `next/headers` `cookies()` is the canonical primitive both runtimes already use; Auth.js v5 versions track Next.js majors with a lag, adding compatibility risk that Option A does not have. Option C is rejected as unsafe (`localStorage` for refresh tokens) and architecturally regressive (loses RSC personalization).
**Libraries:** —

### phase-02-auth-frontend/TD-02

**Recommendation:** Three reasons. (1) **Defense in depth on the cookie content** — `httpOnly` blocks JS, encryption blocks accidental log/proxy inspection; the marginal cost is one ~3KB dep. (2) **Single cookie to manage** simplifies logout (one `session.destroy()` call) and avoids the orphan-cookie failure mode of Option A. (3) **Room to carry minimal user metadata** (`userId`, `email`, `channelSlug`) lets `app/layout.tsx` RSC render the authenticated chrome (avatar, channel name) without a per-render `/auth/me` round-trip — Phase 04+ gains compound here. Option A is a viable downgrade if the team rejects `iron-session` for any reason; the migration A→B (or B→A) is a one-Route-Handler refactor with no test changes downstream because the BFF interface is unchanged. Option C is rejected: it solves a problem (server-side revocation) the project does not have at the cost of infrastructure the project does not own.
**Libraries:** iron-session

### phase-02-auth-frontend/TD-03

**Recommendation:** The single-flight detail is non-trivial and goes in the helper from day one — tested by MSW with a "two concurrent intercepted upstream calls; one refresh expected" assertion. Option B's client-driven pattern is rejected because it doesn't replace Option A (RSC still needs server-side refresh) — adopting B means doing both. Option C's pre-emptive timer is rejected because the failure modes (multiple tabs, sleep/wake) outweigh the latency saving and force a `"use client"` shell near the root.
**Libraries:** —

### phase-02-auth-frontend/TD-04

**Recommendation:** Three reasons. (1) **Decoupled from TD-05** — works with Route Handlers OR Server Actions; the form code does not change if TD-05 is revisited later. (2) **Aligned with shadcn's canonical form primitive** — the project already commits to `radix-nova` shadcn (`components.json`); `npx shadcn@latest add form` produces react-hook-form wrappers; choosing react-hook-form means using the supported primitive instead of hand-rolling around it. (3) **Zod-first developer ergonomics match the rest of the FE foundation** — `next-frontend-config-base/TD-01` chose Zod 4 for env; the same schemas-as-source-of-truth pattern carries to forms with zero new validator paradigm. Option B is rejected for impedance with shadcn's primitive and for over-investing in progressive-enhancement that the strict-BFF model does not require. Option C is rejected for the per-field boilerplate and the loss of client-side feedback on a project that values quick, type-safe form iteration.
**Libraries:** react-hook-form, @hookform/resolvers

### phase-02-auth-frontend/TD-05

**Recommendation:** Three reasons. (1) **Strict-BFF alignment.** `next-frontend-config-base/TD-03` named Route Handlers as the BFF surface; Option A keeps every mutation visible under `app/api/**`. (2) **Test scaffold already exists** — `next-frontend/CLAUDE.md` § Testing and `next-frontend-msw-foundation` were authored for Route-Handlers-as-functions; Option A reuses them with zero invention. (3) **Single mutation surface** — Phase 02 sets the precedent for Phases 03–07; uniformity beats per-mutation idiom-picking when the cost of inconsistency compounds (Option C). Option B has real ergonomic appeal for the simplest forms but fragments the BFF surface and forces test-pattern reinvention; if the team later wants progressive enhancement for specific forms, the migration A→B is per-form and doesn't require touching unrelated routes — A is the safer default and the cheaper baseline.
**Libraries:** —

### phase-02-auth-frontend/TD-06

**Recommendation:** Two reinforcing reasons. (1) **No first-render flicker, no round-trip** — the session is delivered in the same response as the page HTML; the Client Provider hydrates with the correct initial state; users never see "Login" briefly turn into their avatar. (2) **No new BFF endpoint** — the cookie is the source of truth, RSC reads it, the Provider broadcasts it; the BFF surface stays minimal. The `router.refresh()` requirement after mid-session mutations is a small price (one line in the relevant mutation handler) for the structural benefits. Option B is rejected for the double-read-and-flicker; Option C is dominated by Option B and rejected.
**Libraries:** —

### phase-02-auth-frontend/TD-07

**Recommendation:** Three reasons. (1) **First-paint-correct** — the user sees the right outcome on the first paint, no skeleton, no flicker. (2) **Single integration pattern across both flows** — confirmation is RSC-only; reset is RSC + Client form (TD-04, TD-05 patterns reused) — both share the "RSC owns the token, Client Component owns the input" split. (3) **Email-prefetch behavior** is solved at the backend's idempotent-confirmation level (a small note for `/plan-build` to confirm; not a separate TD). Option B's Route-Handler-as-link-target adds redirects for no clean gain. Option C is dominated.
**Libraries:** —

### openapi-docs-nestjs/TD-01

**Recommendation:** é a única opção que preserva as decisões anteriores (`class-validator` em TD-06 de phase-02-auth) sem re-platform; o CLI plugin com `classValidatorShim: true` aproveita os decoradores `class-validator` existentes para inferir schemas, mantendo o boilerplate baixo. Nestia tem mérito técnico real mas o custo de migração do stack de validação inviabiliza-a sem uma decisão upstream de supersede de TD-06. Manual authoring é descartado.
**Decision:** A (@nestjs/swagger + CLI plugin)
**Libraries:** @nestjs/swagger
**Revisions:**

- 2026-05-12 — Esclarece que o CLI plugin (`classValidatorShim: true`) cobre apenas inferência de schemas de DTOs a partir de `class-validator`; documentação de operações, respostas tipadas por status code, contratos de erro (alinhados ao envelope de phase-02-auth/TD-07) e exemplos exigem decoradores explícitos (`@ApiOperation`, `@ApiResponse`, `@ApiBody`, `@ApiParam`, `@ApiQuery`, `@ApiExtraModels`). _Rationale:_ openapi.json gerado pelo bootstrap atual está genérico — sem detalhes de parâmetros, schemas de retorno por status, nem contratos de erro — porque a base instalada se apoiou só na introspecção automática. Esta revisão fixa que enriquecimento via decoradores explícitos faz parte da Option A escolhida, não é trabalho fora do escopo do TD.

### openapi-docs-nestjs/TD-02

**Recommendation:** o custo marginal sobre Option A é apenas um npm script (~15 linhas) e o benefício é uma fundação correta para futura integração FE (codegen offline) sem perder a UI interativa que dev/QA usam. Option B sozinho pune a experiência de desenvolvimento em dev/local; Option A sozinho compromete o pipeline de codegen futuro. Combinar é dominante.
**Decision:** C (Runtime UI + openapi.json exportado)
**Libraries:** —

### openapi-docs-nestjs/TD-03

**Recommendation:** alinha com a postura defensiva já estabelecida em phase 02 e não compromete consumidores legítimos (o `openapi.json` commitado em TD-02 cumpre o papel de "spec consultável fora da UI"). Re-abrir como Option A ou C é trivial no futuro se um caso de uso de API pública aparecer.
**Decision:** B (Apenas em dev/staging via env flag)
**Libraries:** —

## Inherited Conventions

- Backend config uses `@nestjs/config` with namespaced `registerAs(name, () => ({...}))` factories — one file per domain in `src/config/`. _(from phase 01)_
- Env variables are validated by a Joi schema in `src/config/env.validation.ts`, passed to `ConfigModule.forRoot({ validationSchema, validationOptions: { allowUnknown: true... _(from phase 01)_
- Config is injected into modules via `ConfigType<typeof xxxConfig>` and `@Inject(xxxConfig.KEY)`; the same factory is importable as a plain function... _(from phase 01)_
- `data-source.ts` loads `.env` via `import 'dotenv/config'` at the top, then imports `databaseConfig` and calls it as a plain function. _(from phase 01)_
- Database connection parameters (host, port, etc.) are sourced from a single `databaseConfig` factory — never duplicated between `AppModule` and `data-source.ts`. _(from phase 01)_
- `TypeOrmModule.forRootAsync` is used (not `forRoot`), with `imports: [ConfigModule]`, `inject: [databaseConfig.KEY]`, `useFactory` returning options... _(from phase 01)_

## Inherited Deferred Capabilities

| Capability | Status | Origin phase | Rationale |
|-----------|--------|--------------|-----------|
| Telas de frontend | deferred | phase-01-configuracao-base | `next-frontend/` is not initialized in this phase; UI surfaces start in a later phase. |
| Telas de cadastro, login, confirmação de conta e recuperação de senha | deferred | phase-02-auth | `next-frontend/` is not initialized in this phase; UI surfaces start in a later phase. |
| "Confirmação de conta via e-mail com link de ativação" | deferred | phase-02-auth-frontend | deferred_to_next_phase — UI landing screen de-scoped 2026-05-14; FE confirmation flow (TD-07) picked up by a future phase. BE side unchanged in `phase-02-auth`. |
| "Logout" | deferred | phase-02-auth-frontend | deferred_to_next_phase — logout button lives inside authenticated chrome (typically Phase 04). Phase 02 still implements POST `/api/auth/logout` (BFF route handler + `session.destroy()`) so the contract is ready when the chrome lands. |
| "Recuperação de senha (destination screen / set-new-password)" | deferred | phase-02-auth-frontend | deferred_to_next_phase — `/forgot-password` ships this phase sending the e-mail; the reset-password destination screen is absent from Figma → link destination remains a 404 until a later phase delivers the screen via `/screen-inventory` extension run. Documented as a known gap. |
| "Telas de cadastro, login, confirmação de conta e recuperação de senha" | deferred | phase-02-auth-frontend | a tela de confirmação da conta não será implementada nesta fase corrente, será adiada — the umbrella bullet's full coverage requires the confirmação and reset-password destination screens; both are deferred per Non-UI rows above. The 3 ship-this-phase telas (signup, login, forgot-password) are inventoried and covered by their own verbs; the umbrella bullet itself is deferred to the phase that lands the missing screens. |

## UI Inventory

_No screen inventory — UI↔API sync deferred. Run /screen-inventory phase-03-videos and then rerun /plan-context phase-03-videos to activate UI checks._

## Non-UI / Deferred Capabilities

_None._

## Testing Requirements

### nestjs-project

| Artifact type | Required layers |
|---------------|-----------------|
| Entity (`*.entity.ts`) | Integration: constraints, defaults, `select: false` |
| Service with branching + DB | Unit: branch logic (mock repo) + Integration: DB contract |
| Service with DB only (no branching) | Integration: DB contract |
| Service with configured lib (JWT, cache) | Unit: real lib with test config |
| Service with side-effect dep (email, storage) | Integration: real capture service (Mailpit) or local adapter |
| Module with configured imports | Unit: compilation test |
| Controller | E2E only — do NOT write unit tests |
| DTO | E2E: one validation wiring test per endpoint |
| Guard (delegates to service for business logic) | E2E + Unit if complex internal logic |
| Guard (simple, delegates to Passport) | E2E only |
| Strategy (Passport) | E2E via guard |
| Pipe (custom transformation/validation) | Unit |
| Interceptor (response transform, logging) | Unit and/or E2E |
| Exception Filter | Unit + E2E |
| Middleware | E2E |
