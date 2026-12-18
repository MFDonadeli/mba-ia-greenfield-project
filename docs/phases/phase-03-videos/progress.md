# phase-03-videos — Progress

**Status:** completed
**SIs:** 11/11 completed

### SI-03.1 — Infra: subir valkey, minio e ffmpeg no ambiente Docker
- **Status:** completed
- **Tests:** no tests (Infra) — 5/5 acceptance criteria verified manually
- **Observations:**
  - Pinned `valkey/valkey:9.2.2` and `cgr.dev/chainguard/minio:latest-dev@sha256:57d8e2d5…` (MinIO RELEASE.2026-12-14T00-10-59Z, observed 2026-12-17). The image has no `curl`, so the MinIO healthcheck uses `wget -q --spider`.
  - Out of scope: the `db` service has no named volume (only the image's anonymous volume), so `docker compose down` + `up` (required by AC #5) starts Postgres with an empty database. Migrations were re-applied; the previous anonymous volume was left untouched on disk. Suggest a separate task to add a named volume for `db`.

### SI-03.2 — Configurar namespaces de storage e fila e registrar o módulo de fila
- **Status:** completed
- **Tests:** 22 passing (env.validation.integration-spec, storage.config.spec, queue.module.spec + regression swagger.config.spec)
- **Observations:**
  - **Plan divergence (user-approved):** `@nestjs/bullmq` pinned to `11.0.5` instead of the plan's `12.0.2`. Reason: 12.x (and `@nestjs/bull-shared` 12.x) ships ESM-only (`"type": "module"`), and the project's Jest/ts-jest setup is CommonJS, so test suites cannot load it. 11.0.5 is CommonJS, peers `@nestjs/common`/`@nestjs/core` `^10 || ^11` and `bullmq` `^3 … ^6`. `bullmq` stays at `6.7.15`. Pending at phase close: Revision on `phase-03-videos/TD-01` + `library-refs.md` update (not edited now, to keep `/implement` freshness).
  - **Plan divergence (user-approved):** added `ioredis@5.11.1` (not in the plan). `bullmq` 6 declares the Redis client as an optional peer (`ioredis >=5.0.0` or `redis >=5.0.0`) and fails at runtime without one. 6.2.0 was rejected by npm (ERESOLVE: `typeorm@0.3.28` peerOptional `ioredis ^5.0.4`); 5.11.1 satisfies both peers. Same phase-close follow-up as above.
  - BullMQ 6 removed `Queue.client`; the raw client now lives on `queue.getBackend().client` with a narrowed `IRedisClient` type (no `keys`). `library-refs.md` does not mention this; the spec asserts prefixes through the public `toKey()`/`getJob()` API instead.
  - `QueueModule` imports `ConfigModule.forFeature(queueConfig)` inside `forRootAsync` so it is self-contained (works without relying on the app-level global `load`).
  - Existing `env.validation.integration-spec.ts` `requiredEnv` fixture gained the three new required S3 keys; without them the pre-existing SWAGGER_ENABLED cases would fail on missing keys.

### SI-03.3 — Implementar StorageModule com clientes S3 interno e público
- **Status:** completed
- **Tests:** 14 passing (storage.module.spec, storage.service.integration-spec)
- **Observations:**
  - `StorageModule` imports `ConfigModule.forFeature(storageConfig)` + `forFeature(appConfig)` (NODE_ENV via `app.nodeEnv`) so it is self-contained for the worker context; it destroys both S3 clients on `onApplicationShutdown`. Client construction lives in `src/storage/s3-client.factory.ts`.
  - `listParts` takes an optional `pageSize` (maps to `MaxParts`) so the multi-page AC can be exercised against MinIO with 3 parts; callers omit it in production.
  - `ensureBucket` also tolerates `BucketAlreadyOwnedByYou` (API and worker booting concurrently both try to create it).
  - The integration spec uses throwaway buckets (`streamtube-test-*`) and empties/deletes them in `afterAll`; after the run MinIO had no leftover buckets. The dev bucket `streamtube-media` is created on the first app/worker boot.

### SI-03.4 — Criar entidade Video, migração e gerador de public_id
- **Status:** completed
- **Tests:** 11 passing (public-id.util.spec, video.entity.integration-spec, migrations.integration-spec); full `npm test -- --runInBand` run twice in a row: 29 suites / 182 tests passing both times, with the migrations and video-entity suites in opposite orders across the two runs
- **Observations:**
  - Migration `1797553340558-CreateVideos.ts` generated with `migration:generate` (only Prettier formatting applied afterwards). `migration:run` → `migration:revert` → `migration:run` verified on the dev DB; CreateVideos left applied.
  - `created_at`/`updated_at` use `timestamptz` as the Data Model specifies, unlike the existing tables (plain `TIMESTAMP`).
  - `duration_seconds` (pg `numeric`) is typed `string | null` in the entity, like `size_bytes` (pg returns both as strings); conversion happens at the service boundary.
  - `public_id` uniqueness uses a UNIQUE constraint (`unique: true`, same as `channels.nickname`), which Postgres backs with a unique index.
  - `migrations.integration-spec.ts`: `videos` added to `MANAGED_TABLES`, `Video` added to the entity list, 3 migrations expected; the single revert test became two (CreateVideos, then CreateAuthTokens); `afterAll` still re-applies everything.

### SI-03.5 — Expor endpoints de upload multipart (initiate, part-urls, parts, complete, abort)
- **Status:** completed
- **Tests:** 38 passing for the SI: videos.service.spec (17), videos.module.spec (1), videos.service.integration-spec (4), videos-upload.e2e-spec (10 scenarios from `specs/videos-upload.plan.md`), plus a re-run of openapi-export.integration-spec. Full e2e suite: 4 suites / 62 tests passing.
- **Observations:**
  - Work restarted from scratch after a Windows reboot interrupted the SI; nothing from the first attempt had been written to disk.
  - Fixed a bug left by SI-03.3 in `test/jest-e2e.json`: `rootDir` is `test/`, so the storage setup path must be `<rootDir>/../src/test/setup-storage-env.ts`. With the old path every e2e suite failed to start.
  - `videos.constants.ts` and `videos.types.ts` were added (job options/ids, storage key and the response shapes); not listed in the plan, but they keep literals out of the service and controller.
  - `initiateUpload` aborts the S3 multipart upload if the draft row cannot be saved (compensation, covered by an integration test). `part_count > 10000` (only reachable with a small configured part size) is rejected as UPLOAD_TOO_LARGE.
  - If the enqueue fails after `draft → processing`, the video stays `processing` with no job; per TD-11 the sweep (SI-03.8) re-enqueues it.
  - The global `ThrottlerGuard` from phase 02 (10 req/min per route) also applies to `/videos`. A 10 GiB upload needs about 7 `part-urls` calls, which fits within the limit, but the plan doesn't address throttling for videos. Out of scope; to be decided separately.
  - The regenerated `openapi.json` has empty request-body schemas (`InitiateUploadDto`, `PartUrlsDto`). This is a pre-existing limitation: `openapi:export` runs under ts-node without the Swagger CLI plugin, and `LoginDto` etc. are also empty. Out of scope.

### SI-03.6 — Implementar sonda de mídia, allowlist de formatos e extração de thumbnail
- **Status:** completed
- **Tests:** 61 passing (media-allowlist.spec 54, media-probe.service.integration-spec 7 with real ffprobe/ffmpeg over internal presigned MinIO URLs)
- **Observations:**
  - ffprobe 5.1 does not expose the Matroska `doctype` of `sample.webm`, so real WebM files are accepted through the plan's fallback (WebM-only codecs `vp8`/`vp9`/`av1` + `opus`/`vorbis` under `matroska,webm`). An explicit `doctype` other than `webm` is rejected.
  - A timeout of ffprobe/ffmpeg raises `MediaToolTimeoutError` (transient → `PROCESSING_FAILED` after retries, per the Error Catalog), not `UNREADABLE_MEDIA`. A non-zero exit or JSON without `format` raises `UnreadableMediaError`. Timeouts (30 s probe / 60 s thumbnail) and `maxBuffer` limits live in `media.constants.ts`, and each method takes an optional timeout so the test can use 1 s.
  - Cover art streams (`disposition.attached_pic = 1`) are not counted as the video stream. Every audio stream must be in the allowlist; `audio_codec` reports the first one.
  - `thumbnailTimeSeconds(duration)` (= `min(1, duration/2)`, 0 when the duration is unknown) lives next to `evaluateMedia`, for the worker in SI-03.7.
  - `-v error` was added to the ffmpeg thumbnail command (not in the plan's argument list) so stderr only carries errors; the output is unchanged.
  - Fixtures: sample.mp4 (17.8 KB), sample.webm (30.1 KB), sample.mov (17.9 KB), not-a-video.mp4 (4 KB), generated in the `nestjs-api` container (ffmpeg 5.1); commands in `test/fixtures/README.md`.

### SI-03.7 — Implementar o video-worker e o processamento do job process-video
- **Status:** completed
- **Tests:** 12 passing (worker.module.spec 1, video.processor.spec 8, video.processor.integration-spec 3); unit+integration completa 37 suites/283; e2e completa 4 suites/62 (2× com o video-worker ativo); tsc e lint OK
- **Observations:**
  - Opções do `ConfigModule.forRoot` e do TypeORM extraídas para `src/config/config-module.options.ts` e `src/database/typeorm-options.factory.ts`, compartilhadas por AppModule e WorkerModule (sem duplicação de load/validação).
  - WorkerModule registra `TypeOrmModule.forFeature([Video, Channel, User])`: com `autoLoadEntities`, só `Video` falhava no boot ("Entity metadata for Video#channel was not found").
  - `tsconfig.build.json` passou a excluir `dist-worker` (sem isso o watch do worker reincluía o próprio output → TS5055). `dist/` e `dist-worker/` coexistem (verificado com `nest build` + worker em watch).
  - Segurança: ffprobe/ffmpeg ecoam a URL de entrada no stderr; a URL pré-assinada (credencial) vazava para a mensagem de erro e para o `failedReason` do job no Valkey. `MediaProbeService` agora troca a URL por `<input>` (ajuste em arquivo da SI-03.6, com asserção nova no integration-spec de mídia).
  - Cleanup do `test/videos-upload.e2e-spec.ts` ajustado: com o worker real consumindo o prefixo `bull`, `job.remove()` falhava com "locked by another worker"; agora espera o job sair de `active` antes de remover e apaga também o thumbnail. Os uploads e2e (bytes não-vídeo) terminam `failed`, como o spec já permite.
  - ACs com o container real: `video-worker` sobe só com o contexto Nest (sem porta/HTTP); sample.mp4 → `ready` (2.000 s, 320×240, mp4/h264/aac) com thumbnail `image/jpeg`; not-a-video.mp4 → `failed`/`UNREADABLE_MEDIA` com `attemptsMade=1`; redelivery de vídeo `ready` não altera colunas (coberto no integration-spec). Dados de teste removidos (linhas, objetos, jobs).
  - Unknown job name → `UnrecoverableError`; `duration_seconds` gravado com `toFixed(3)`; `onFailed` só grava `PROCESSING_FAILED` na última tentativa e apenas loga se a própria escrita falhar.

### SI-03.8 — Implementar a varredura de uploads abandonados e reenfileiramento
- **Status:** completed
- **Tests:** 19 passing nos testes do worker (videos-sweep.service.integration-spec 5, sweep.scheduler.integration-spec 1, video.processor.spec 9 com o novo caso de despacho do sweep, demais 4); unit+integration completa 39 suites/290; e2e completa 4 suites/62; tsc e lint OK
- **Observations:**
  - O delete de rascunho é condicionado a `status = 'draft'` (um `complete` concorrente não apaga um vídeo que já foi para `processing`). Job em estado `unknown` (sumiu entre `getJob` e `getState`) é tratado como ausente e recriado.
  - `process()` virou um despacho por `job.name` (`process-video` → fluxo da SI-03.7; `sweep-abandoned-uploads` → `VideosSweepService.sweep(new Date())`; outro → `UnrecoverableError`).
  - O teste de job `failed` residual cria a falha com um `Worker` manual (`processor: null`, `autorun: false`, `getNextJob` + `moveToFailed`), no prefixo `bull-test`, sem depender do worker real.
  - ACs com o container real (prefixo `bull`): rascunho de 25h → linha apagada e `UploadId` fora de `ListMultipartUploads`; rascunho de 1h mantido com o mesmo `upload_id`; `processing` sem job → `process-{id}` criado e levado a `ready` pelo worker; `getJobSchedulers()` lista um único `sweep-abandoned-uploads` com `every=3600000` antes e depois de `docker compose restart video-worker`. O caso "job ainda waiting/active não duplica" ficou coberto pelo integration-spec (com o worker real o job é consumido na hora). Dados de teste removidos.
  - Um scheduler `every` executa a primeira varredura já no boot do worker (log `Sweep: 0 abandoned draft(s) deleted, 0 video(s) re-enqueued`).
  - Fora de escopo (anotado): os jobs concluídos ficam retidos no Valkey (padrão do BullMQ, sem `removeOnComplete`); o sweep acumula ~24 jobs/dia. Avaliar `removeOnComplete`/`removeOnFail` no template do scheduler e nos jobs `process-video` (este último interage com a detecção de estado terminal do sweep).

### SI-03.9 — Expor leitura do vídeo e URLs de reprodução e download
- **Status:** completed
- **Tests:** content-disposition.util.spec 5; videos.service.spec +17 casos de leitura; videos.service.integration-spec +2 (Range 206, Content-Disposition); test/videos-read.e2e-spec.ts 8 cenários (gerado de `specs/videos-read.plan.md`); unit+integration completa 40 suites/311; e2e completa 5 suites/70; tsc e lint OK
- **Observations:**
  - `GET /videos/:publicId` documenta só `200/401/404`: o plano lista `409` para as três rotas, mas o API Contract dessa rota não tem `409` (só playback/download emitem `VIDEO_NOT_READY`). Segui o contrato.
  - Respostas tipadas por classes com `@ApiProperty` (`VideoResponseDto`, `SignedVideoUrlDto`) em `dto/video-response.dto.ts`; por serem explícitas, aparecem completas no `openapi.json` mesmo com o export via ts-node sem o plugin do swagger. Mapper puro em `src/videos/video-response.mapper.ts` (`size_bytes` e `duration_seconds` convertidos para número; o service assina o thumbnail).
  - `buildContentDisposition`: o fallback ASCII remove acentos (NFKD), troca o resto fora de ASCII imprimível por `_` (inclusive CR/LF, evitando quebra de header) e escapa `"`/`\`; `filename*` também codifica `'()*` (RFC 5987).
  - O e2e semeia vídeos direto pelo repositório e limpa as tabelas no `afterAll`: as linhas `processing` sem job seriam reenfileiradas pela varredura horária do `video-worker` em execução.
  - `openapi.json` regenerado (+3 paths, schemas `VideoResponseDto` e `SignedVideoUrlDto`).

### SI-03.10 — Verificar o fluxo ponta a ponta com o video-worker real
- **Status:** completed
- **Tests:** test/videos-flow.e2e-spec.ts 3 passing (com o `video-worker` do Compose); unit+integration completa 40 suites/311; e2e completa 6 suites/73; tsc e lint OK
- **Observations:**
  - Sinal de worker vivo: além do scheduler `sweep-abandoned-uploads` (que o plano indica), o `beforeAll` exige `queue.getWorkersCount() > 0`. O scheduler fica persistido no Valkey depois que o worker para, então sozinho não atenderia o AC "worker parado → falha no beforeAll". Verificado: com `docker compose stop video-worker`, a suíte falha em ~1,9 s com "video-worker não está rodando — docker compose up -d video-worker"; worker religado em seguida.
  - `UPLOAD_PART_SIZE_BYTES=5242880` é definido só nesta suíte (antes do compile do AppModule, restaurado no `afterAll`), para não alterar o part size de 16 MiB que `videos-upload.e2e-spec.ts` assume. O teste confere `part_count = 3` na resposta da API para o blob de 11 MiB.
  - O polling (500 ms, limite 60 s) limpa o `ThrottlerStorage` a cada iteração: o throttler global (10 req/min por rota) devolveria 429 num polling longo. Relacionado ao item fora de escopo já anotado (throttler global aplicado a /videos).
  - O ciclo `draft → processing → ready` é observado pelas respostas HTTP (201 `draft`, 202 `processing`, polling até `ready`); o download confere byte a byte com `sample.mp4` e o `filename*` UTF-8.
  - Limpeza no `afterAll`: espera o job sair de `active`, remove jobs, apaga original/thumbnail e limpa as tabelas. Sem sobras em banco, MinIO ou Valkey após a rodada completa.
  - `testTimeout` definido por suíte (`jest.setTimeout(90_000)`), sem alterar `test/jest-e2e.json`.

### SI-03.11 — Atualizar CLAUDE.md (raiz e nestjs-project) com a seção de vídeos
- **Status:** completed
- **Tests:** no tests (Docs) — 4/4 acceptance criteria verificados (grep + comandos de readiness executados como documentados); suíte completa sem regressão: unit+integration 40 suites/311, e2e 6 suites/73, tsc e lint OK
- **Observations:**
  - A pedido do usuário, o CLAUDE.md descreve o estado REAL do código, não o do plano: versões instaladas (`@nestjs/bullmq` 11.0.5, `bullmq` 6.7.15, `ioredis` 5.11.1, AWS SDK 3.1193.0, ffmpeg/ffprobe 5.1.9 da imagem Debian 12), só scripts de `package.json` e serviços do `compose.yaml` que existem (todo caminho e script citado foi conferido no disco), e a limitação conhecida do throttler global (10 req/min por rota) em `/videos` (polling frequente de `GET /videos/:publicId` recebe 429).
  - Raiz: além do Message Queue (Valkey + BullMQ), `video-worker` e MinIO, corrigida a linha do API Container ("uploads to storage" → emite URLs pré-assinadas; os bytes não passam pela API).
  - `nestjs-project/CLAUDE.md`: readiness de `valkey` (`valkey-cli ping`), `minio` (`curl …/minio/health/live` → 200) e `video-worker` (log `video-worker started`); lista de Services completa (inclui `mailpit`, que faltava); scripts `start:worker*`, `test:integration`, `openapi:export`; isolamento `QUEUE_PREFIX=bull-test` e exigência do `video-worker` no e2e; seção "Jest Configuration" atualizada com os setupFiles reais; nova seção "Videos" (módulos, endpoints, ciclo de status, allowlist, fila/worker, storage e `S3_ENDPOINT` vs `S3_PUBLIC_ENDPOINT`, chaves de ambiente com defaults do Joi, versões, limitações).
  - Fora de escopo (anotado): `.env.example` não traz `UPLOAD_*`, `PLAYBACK_URL_TTL_SECONDS` nem `QUEUE_PREFIX` (todos têm default no Joi); a tabela de chaves do CLAUDE.md indica quais estão ou não no `.env.example`.

### Final verification
- **Status:** completed
- **Tests:** `npm test` 40 suites/311 (2×) e `npm run test:e2e` 6 suites/73 (2×), ambos executados exatamente assim, sem flags extras, com o `video-worker` rodando; infra healthy; `migration:run` sem pendências; `tsc --noEmit` exit 0; `npm run lint` 0 erros (23 warnings pré-existentes em `src/auth/auth.service*.spec.ts`); `npm run build` OK (`dist/main.js`), `dist-worker/` preservado e `tsc -p tsconfig.worker.json` OK
- **Observations:**
  - **Correção da verificação final:** `npm run test:e2e` sem flags falhava (4/6 suites, 22/73 testes, nas duas tentativas) porque o script não tinha `--runInBand`, embora o CLAUDE.md dissesse "already configured": o Jest rodava as suites em processos paralelos sobre o mesmo banco (`duplicate key` / `violates foreign key constraint` vindos de 3 PIDs). Até a fase 02 só a suite de auth usava o banco; as 3 suites novas da fase 03 expuseram o problema. Com `-- --runInBand` passava 73/73.
  - Como o critério de aceite do desafio cita literalmente `npm test` e `npm run test:e2e` (rodados sem flags pelo avaliador), e as suites de integração também compartilham o banco, os dois scripts passaram a incluir a flag: `"test": "jest --runInBand"` e `"test:e2e": "jest --config ./test/jest-e2e.json --runInBand"`.
  - Os dois CLAUDE.md foram ajustados: `-- --runInBand` deixou de ser necessário nesses scripts, a explicação do porquê foi mantida, e foi anotado que `npm run test:cov` e invocações diretas de `npx jest` continuam precisando da flag à mão.
  - Pendências do fechamento da fase (instrução do usuário): Revision no TD-01 e atualização do `library-refs.md` (`@nestjs/bullmq` 11.0.5 em vez de 12.0.2, `ioredis` 5.11.1, BullMQ 6 `getBackend().client` no lugar de `Queue.client`).
