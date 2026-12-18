---
kind: phase
name: phase-03-videos
test_specs_aware: true
sources_mtime:
  docs/phases/phase-03-videos/context.md: "2026-12-17T17:39:13-05:00"
  docs/phases/phase-03-videos/library-refs.md: "2026-12-17T17:39:54-05:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-17T17:37:35-05:00"
  docs/decisions/technical-decisions-openapi-docs-nestjs.md: "2026-12-16T23:07:58-05:00"
---

# Phase 03 — Upload e Processamento de Vídeos

## Objective

Deliver the backend for "Upload e Processamento de Vídeos": a file storage service (videos and thumbnails) and a background processing service (queues) running in Compose; resumable upload of files up to 10GB without impacting performance, with the video automatically pre-registered as a draft when the upload starts; automatic post-upload processing (duration and metadata extraction) and thumbnail generation from a video frame; a unique URL per video; streaming playback without a full download; and download of the video by the user — proven by an upload of up to 10GB that works, automatic processing, working streaming and generated unique URLs.

---

## Step Implementations

### SI-03.1 — Infra: subir valkey, minio e ffmpeg no ambiente Docker

**Description:** Coloca no Compose de `nestjs-project/` os serviços reais de fila e de armazenamento, e o `ffmpeg` na imagem de desenvolvimento. É a base que todas as SIs seguintes usam (o desafio exige fila e storage reais no Compose).

**Technical actions:**

1. Adicionar o serviço `valkey` em `nestjs-project/compose.yaml`:
   - imagem `valkey/valkey` com tag de versão fixa;
   - `command: ["valkey-server", "--maxmemory-policy", "noeviction"]`;
   - healthcheck `valkey-cli ping`, sem porta publicada;

   (per `phase-03-videos/TD-01` Decision + Note).
2. Adicionar o serviço `minio` em `nestjs-project/compose.yaml`:
   - imagem Chainguard fixada por digest, `cgr.dev/chainguard/minio:latest-dev@sha256:…`, a variante com shell; digest e data da observação ficam registrados em comentário no YAML;
   - `command: ["server", "/data"]`;
   - `MINIO_ROOT_USER` / `MINIO_ROOT_PASSWORD` interpolados de `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` do `.env`;
   - porta `9000` publicada e volume nomeado `minio-data`;
   - healthcheck que sonda `http://localhost:9000/minio/health/live` de dentro do próprio contêiner. É auto-sonda, então `localhost` é correto aqui; confirmar após o pull se o cliente HTTP disponível na imagem é `curl` ou `wget`;

   (per `phase-03-videos/TD-06` Decision + Note, `phase-03-videos/TD-04`).
3. Fazer `nestjs-api` declarar `depends_on` de `valkey` e `minio` com `condition: service_healthy`, ao lado do `db` já existente (per `phase-03-videos/TD-06` Note).
4. Em `nestjs-project/Dockerfile.dev`, incluir `ffmpeg` no `apt install` já existente (`procps curl ffmpeg`). Isso traz `ffprobe` e `ffmpeg` para a imagem compartilhada pela API, pelo worker e pelos testes (per `phase-03-videos/TD-07`).
5. Acrescentar a `nestjs-project/.env.example` e `nestjs-project/.env` as chaves `S3_ENDPOINT=http://minio:9000`, `S3_PUBLIC_ENDPOINT=http://localhost:9000`, `S3_REGION=us-east-1`, `S3_ACCESS_KEY_ID=streamtube`, `S3_SECRET_ACCESS_KEY=streamtube-secret`, `S3_FORCE_PATH_STYLE=true`, `S3_BUCKET=streamtube-media`, `REDIS_HOST=valkey` e `REDIS_PORT=6379`. Usar nomes de serviço do Compose, nunca `localhost`, exceto `S3_PUBLIC_ENDPOINT`, que é a URL vista pelo navegador (per `phase-03-videos/TD-04`).

**Tests:** _(empty — Infra)_

**Dependencies:** none

**Acceptance criteria:**

- `docker compose up -d --build` seguido de `docker compose ps` mostra `valkey` e `minio` com status `healthy`, e `nestjs-api` em execução.
- `docker compose exec valkey valkey-cli CONFIG GET maxmemory-policy` retorna `noeviction`.
- `docker compose exec nestjs-api curl -fsS http://minio:9000/minio/health/live` retorna `200` (rede do Compose por nome de serviço).
- `docker compose exec nestjs-api ffprobe -version` e `docker compose exec nestjs-api ffmpeg -version` terminam com código 0.
- Depois de `docker compose down` e `docker compose up -d`, o volume `minio-data` continua existindo (`docker volume ls`).

---

### SI-03.2 — Configurar namespaces de storage e fila e registrar o módulo de fila

**Description:** Valida e expõe por namespaces tipados as chaves de storage, upload, playback e fila, e liga o BullMQ ao `valkey`. É a configuração de que o storage (SI-03.3), a API (SI-03.5) e o worker (SI-03.7) dependem.

**Technical actions:**

1. Estender `src/config/env.validation.ts` com as regras Joi da tabela de chaves (per `phase-03-videos/TD-04`):
   - `S3_ENDPOINT` uri opcional e `S3_PUBLIC_ENDPOINT` uri opcional;
   - `S3_REGION` com default `us-east-1`;
   - `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` e `S3_BUCKET` obrigatórios;
   - `S3_FORCE_PATH_STYLE` `'true'|'false'` com default `'false'`;
   - `UPLOAD_MAX_BYTES` com default `10737418240`;
   - `UPLOAD_PART_SIZE_BYTES` com min `5242880` e default `16777216`;
   - `UPLOAD_URL_TTL_SECONDS` com default `3600` e `PLAYBACK_URL_TTL_SECONDS` com default `21600`;
   - `REDIS_HOST` com default `valkey` e `REDIS_PORT` porta com default `6379`;
   - `QUEUE_PREFIX` string opcional com default `bull` (isolamento da fila nos testes, per `phase-03-videos/TD-12` Note).
2. Criar `src/config/storage.config.ts` com `registerAs('storage', …)`:
   - `endpoint` e `publicEndpoint` (fallback para `endpoint`);
   - `region`, `accessKeyId`, `secretAccessKey`, `bucket`;
   - `forcePathStyle` (boolean a partir da string, no mesmo padrão de `SWAGGER_ENABLED`);
   - `uploadMaxBytes`, `uploadPartSizeBytes`, `uploadUrlTtlSeconds`, `playbackUrlTtlSeconds`;

   (per `phase-03-videos/TD-04`, `phase-01-configuracao-base/TD-03`).
3. Criar `src/config/queue.config.ts` com `registerAs('queue', …)` → `{ connection: { host, port }, prefix }`, e incluir `storageConfig` e `queueConfig` no `load` do `ConfigModule.forRoot` em `src/app.module.ts` (per `phase-03-videos/TD-01`, `phase-01-configuracao-base/TD-01`). Também criar `src/test/setup-queue-env.ts`, que define `process.env.QUEUE_PREFIX = 'bull-test'`, e registrá-lo **apenas** em `setupFiles` do jest de `package.json` (unit + integration, depois de `dotenv/config`). O `test/jest-e2e.json` **não** o recebe, para que o e2e use o prefixo default `bull` e o `video-worker` real consuma (per `phase-03-videos/TD-12` Note).
4. Instalar as versões exatas de `bullmq@6.7.15` e `@nestjs/bullmq@12.0.2` (dentro do contêiner `nestjs-api`), conforme `library-refs.md` (per `phase-03-videos/TD-01`).
5. Criar `src/queue/queue.module.ts` com as constantes em `src/queue/queue.constants.ts` (`VIDEO_PROCESSING_QUEUE = 'video-processing'`, `PROCESS_VIDEO_JOB = 'process-video'`, `SWEEP_ABANDONED_UPLOADS_JOB = 'sweep-abandoned-uploads'`):
   - `BullModule.forRootAsync({ inject: [queueConfig.KEY], useFactory: (cfg) => ({ connection: cfg.connection, prefix: cfg.prefix }) })`;
   - `BullModule.registerQueue({ name: VIDEO_PROCESSING_QUEUE })`;
   - reexporta o `BullModule`, para que quem importar `QueueModule` possa usar `@InjectQueue(VIDEO_PROCESSING_QUEUE)`;

   (per `phase-03-videos/TD-01`).

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `envValidationSchema` | Integration: novas chaves (defaults, obrigatórias, `UPLOAD_PART_SIZE_BYTES` mínimo, `S3_FORCE_PATH_STYLE` enum, `QUEUE_PREFIX` default `bull`) | `src/config/env.validation.integration-spec.ts` |
| `storageConfig` | Unit: fallback `publicEndpoint → endpoint`, `forcePathStyle` string→boolean | `src/config/storage.config.spec.ts` |
| `QueueModule` | Unit: compilation test com conexão real ao `valkey` sob o prefixo de teste `bull-test` | `src/queue/queue.module.spec.ts` |

**Dependencies:** SI-03.1 — o serviço `valkey` e as chaves no `.env` precisam existir.

**Acceptance criteria:**

- A API sobe com os valores do `.env.example` sem erro de validação.
- Sem `S3_ACCESS_KEY_ID`, o boot falha com erro Joi que cita a chave ausente.
- `UPLOAD_PART_SIZE_BYTES=1048576` é rejeitado no boot (mínimo 5 MiB).
- Com `S3_PUBLIC_ENDPOINT` ausente, `storageConfig().publicEndpoint` é igual a `S3_ENDPOINT`.
- Um `Queue` resolvido de `QueueModule` consegue adicionar um job no `valkey` (`docker compose exec valkey valkey-cli KEYS 'bull:video-processing:*'` lista as chaves da fila).
- Com `QUEUE_PREFIX=bull-test`, os jobs adicionados ficam sob `bull-test:video-processing:*` e não são consumidos pelo `video-worker` do Compose, que usa o prefixo default `bull`.

---

### SI-03.3 — Implementar StorageModule com clientes S3 interno e público

**Description:** Encapsula todo o acesso ao object storage (multipart, presign, put e get) atrás de um `StorageService`. Usa dois clientes: o interno faz I/O e o público só assina URLs. A API e o worker falam com o MinIO, e com o S3 em produção, sem que nenhum byte de vídeo passe pela API.

**Technical actions:**

1. Instalar as versões exatas de `@aws-sdk/client-s3@3.1193.0` e `@aws-sdk/s3-request-presigner@3.1193.0`, as duas com a mesma versão (per `phase-03-videos/TD-14`).
2. Criar `src/storage/storage.module.ts` com dois providers por factory sobre `storageConfig`, `S3_INTERNAL_CLIENT` (`endpoint`) e `S3_PUBLIC_CLIENT` (`publicEndpoint`). Ambos usam `new S3Client({ endpoint, region, forcePathStyle, credentials, requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED' })`. O módulo exporta `StorageService` (per `phase-03-videos/TD-04`, `phase-03-videos/TD-14` Note).
3. Criar `src/storage/storage.service.ts` com os métodos abaixo (per `phase-03-videos/TD-02`, `phase-03-videos/TD-10`, `phase-03-videos/TD-08`):
   - `createMultipartUpload(key, contentType)` → `UploadId`;
   - `presignUploadPart(key, uploadId, partNumber, ttlSeconds)`, que assina com o cliente **público**;
   - `listParts(key, uploadId)`, que pagina por `NextPartNumberMarker` até `IsTruncated = false`;
   - `completeMultipartUpload(key, uploadId, parts)`, com as partes ordenadas por `PartNumber`;
   - `abortMultipartUpload(key, uploadId)`, que trata `NoSuchUpload` como sucesso;
   - `presignGetObject(key, ttlSeconds, { audience: 'public' | 'internal', contentDisposition? })`, que mapeia `contentDisposition` para `ResponseContentDisposition`;
   - `putObject(key, body, contentType)`, que usa o cliente interno.

   O `expiresIn` é sempre passado explicitamente, porque o default do presigner é 900 s.
4. Em `StorageService.onModuleInit`, quando `NODE_ENV !== 'production'`, garantir o bucket de forma idempotente com `HeadBucket` e, se der 404, `CreateBucket` (per `phase-03-videos/TD-05`).
5. Criar `src/test/setup-storage-env.ts` e registrá-lo em `setupFiles` (depois de `dotenv/config`) no jest de `package.json` e em `test/jest-e2e.json`. O script define `process.env.S3_PUBLIC_ENDPOINT = process.env.S3_ENDPOINT`, para que as URLs assinadas nos testes apontem para `http://minio:9000` dentro do contêiner (per `phase-03-videos/TD-04` — "Tests: `http://minio:9000`").

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `StorageModule` | Unit: compilation test (dois clientes resolvidos) | `src/storage/storage.module.spec.ts` |
| `StorageService` | Integration contra o MinIO real. Cobre: multipart de 2 partes de 5 MiB + cauda enviadas por `fetch` às URLs assinadas (sem headers de checksum); `listParts`; `completeMultipartUpload`; GET assinado com `Range: bytes=0-99` retornando `206`; `contentDisposition` refletido no header da resposta; `abortMultipartUpload` repetido sem erro; bucket criado no init | `src/storage/storage.service.integration-spec.ts` |

**Dependencies:** SI-03.2 — `storageConfig` e as chaves validadas.

**Acceptance criteria:**

- Partes enviadas por `PUT` às URLs de `presignUploadPart`, sem headers de checksum, são aceitas pelo MinIO com `200` e retornam `ETag` (compatibilidade dos checksums `WHEN_REQUIRED`).
- `listParts` devolve todas as partes enviadas, em ordem crescente, mesmo quando há mais de uma página.
- Depois de `completeMultipartUpload`, um `GET` com `Range: bytes=0-99` na URL de `presignGetObject` retorna `206` com exatamente 100 bytes.
- Uma URL de `presignGetObject` com `contentDisposition: 'attachment; filename="a.mp4"'` responde com esse mesmo header `Content-Disposition`.
- `abortMultipartUpload` sobre um upload já abortado não lança erro.
- Com o bucket apagado, iniciar o módulo fora de produção o recria; em `NODE_ENV=production`, nenhum `CreateBucket` é emitido.

---

### SI-03.4 — Criar entidade Video, migração e gerador de public_id

**Description:** Persiste o vídeo com o ciclo de status do processamento e o identificador público. É o pré-cadastro como rascunho que o upload, o worker e a leitura usam.

**Technical actions:**

1. Criar `src/videos/entities/video.entity.ts` (`@Entity('videos')`) com exatamente os campos, tipos, constraints, relações e índices de `### Data Model → Video`. Inclui o enum `VideoStatus` (`draft`, `processing`, `ready`, `failed`) mapeado para o tipo Postgres `videos_status_enum` (nome default do TypeORM, `<tabela>_<coluna>_enum`), e `size_bytes` como `bigint` → `string` (per `phase-03-videos/TD-11` Decision + Note, `phase-03-videos/TD-05`).
2. Gerar a migração `src/database/migrations/{timestamp}-CreateVideos.ts`:
   - cria o tipo `videos_status_enum`, a tabela `videos` e a FK `channel_id → channels.id ON DELETE CASCADE`;
   - cria os índices unique `public_id`, btree `channel_id` e btree `(status, created_at)`;
   - `down` desfaz tudo na ordem inversa.

   Mesmo estilo das migrações existentes.
3. Criar `src/videos/public-id.util.ts` com `generatePublicId(): string`, que retorna `randomBytes(8).toString('base64url')` (11 caracteres, `node:crypto`) (per `phase-03-videos/TD-09`).
4. Atualizar `cleanAllTables` em `src/test/create-test-data-source.ts` para apagar `"videos"` antes de `"channels"`, senão a FK quebra a limpeza das suítes existentes.
5. Estender `src/database/migrations.integration-spec.ts` para incluir a nova migração no `up`/`down` e acrescentar `videos` a `MANAGED_TABLES`. Assim o `beforeAll` dropa `videos_status_enum` (padrão `<tabela>_%_enum`) deixado pelo `synchronize` do teste de entidade, e a migração não falha com "type already exists".

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `Video` | Integration: default `status = draft`, unique `public_id`, enum rejeita valor desconhecido, `ON DELETE CASCADE` a partir de `channels`, `size_bytes` acima de 2³¹ preservado | `src/videos/entities/video.entity.integration-spec.ts` |
| `generatePublicId` | Unit: 11 caracteres no alfabeto `[A-Za-z0-9_-]`, valores distintos em chamadas sucessivas | `src/videos/public-id.util.spec.ts` |
| `CreateVideos` migration | Integration: `up` cria tabela, tipo e índices; `down` remove | `src/database/migrations.integration-spec.ts` |

**Dependencies:** none — usa apenas o `db` e a tabela `channels` já existentes.

**Acceptance criteria:**

- `npm run migration:run` cria a tabela `videos` e o tipo `videos_status_enum`; `npm run migration:revert` os remove.
- Inserir dois vídeos com o mesmo `public_id` falha por violação de unicidade.
- Inserir um vídeo sem `status` grava `draft`.
- Apagar um canal apaga os vídeos dele.
- Um vídeo com `size_bytes = 10737418240` é lido de volta com o mesmo valor.

---

### SI-03.5 — Expor endpoints de upload multipart (initiate, part-urls, parts, complete, abort)

**Route:** POST /videos, POST /videos/:publicId/upload/part-urls, GET /videos/:publicId/upload/parts, POST /videos/:publicId/upload/complete, DELETE /videos/:publicId/upload
**Test Specs:** see `nestjs-project/specs/videos-upload.plan.md`
**Authorization:** Authenticated; operações sobre `:publicId` restritas ao dono (per `### Authorization Matrix`)

**Description:** Implementa o fluxo de upload resumível de até 10GB em que os bytes vão direto ao storage:
- o pré-cadastro do rascunho ao iniciar;
- a emissão das URLs das partes em lotes;
- a retomada;
- a conclusão que dispara o processamento;
- o cancelamento.

**Technical actions:**

1. Criar `src/videos/videos.exceptions.ts` com subclasses de `DomainException` para todos os códigos HTTP de `### Error Catalog`: `VIDEO_NOT_FOUND` 404, `UNSUPPORTED_MEDIA_TYPE` 415, `UPLOAD_TOO_LARGE` 400, `INVALID_PART_NUMBER` 400, `INVALID_VIDEO_STATUS` 409, `UPLOAD_INCOMPLETE` 409, `VIDEO_NOT_READY` 409. O `DomainExceptionFilter` herdado as mapeia (per `phase-02-auth/TD-07`).
2. Criar os DTOs `src/videos/dto/initiate-upload.dto.ts` (`filename`, `mime_type`, `size_bytes`) e `src/videos/dto/part-urls.dto.ts` (`part_numbers`), com as regras de `#### Validation Rules — videos` (per `phase-02-auth/TD-06`).
3. Criar `src/videos/videos.service.ts`. Cada operação resolve o canal do chamador por `channels.user_id = sub` e busca `WHERE public_id = :publicId AND channel_id = :channelId`; se não acha, lança `VIDEO_NOT_FOUND`. Métodos:
   - `initiateUpload`:
     - checa `video/*` e o teto de tamanho;
     - calcula `part_count = ceil(size_bytes / UPLOAD_PART_SIZE_BYTES)`;
     - gera `public_id` com nova tentativa em violação de unicidade, até 5 tentativas, sem `SELECT` prévio (per `phase-03-videos/TD-09`);
     - define `title` a partir do nome do arquivo sem extensão;
     - chama `createMultipartUpload` em `videos/{id}/original`;
     - grava o vídeo em `draft` com `upload_id`.
   - `signUploadParts`: lotes de até 100 URLs.
   - `listUploadedParts`.
   - `completeUpload`:
     - lista as partes pelo servidor e exige `1..part_count` com soma igual a `size_bytes`;
     - chama `completeMultipartUpload`;
     - faz `UPDATE … SET status='processing', upload_id=NULL WHERE id=:id AND status='draft'`;
     - enfileira `process-video` com `{ videoId }`, `jobId: process-{videoId}`, `attempts: 3`, `backoff: { type: 'exponential', delay: 30000 }`.
   - `abortUpload`: `abortMultipartUpload` e depois `DELETE` da linha.

   (per `phase-03-videos/TD-02`, `phase-03-videos/TD-03`, `phase-03-videos/TD-11` Decision + Note, `phase-03-videos/TD-13`).
4. Criar `src/videos/videos.controller.ts` (`@ApiTags('videos')`, `@Controller('videos')`) com as cinco rotas exatamente como em `### API Contracts` (status 201 / 200 / 200 / 202 / 204, corpos snake_case), `@CurrentUser()` para obter o `sub`, e `@ApiOperation` / `@ApiResponse` por status, inclusive os erros com o envelope herdado (per `openapi-docs-nestjs/TD-01` Revision 2026-05-12, `phase-02-auth/TD-02` Note).
5. Criar `src/videos/videos.module.ts`:
   - imports: `TypeOrmModule.forFeature([Video, Channel])`, `StorageModule`, `QueueModule`;
   - providers: `VideosService`; controller: `VideosController`;
   - exporta `VideosService`;
   - registrar `VideosModule` em `AppModule`.

   Depois, regenerar o `openapi.json` exportado (per `openapi-docs-nestjs/TD-02`).

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideosService` | Unit (repositório, storage e fila mockados). Cobre: `video/*` → `UNSUPPORTED_MEDIA_TYPE`; teto → `UPLOAD_TOO_LARGE`; cálculo de `part_count`; `INVALID_PART_NUMBER`; `INVALID_VIDEO_STATUS` fora de `draft`; `UPLOAD_INCOMPLETE` com parte faltando ou soma divergente; nova tentativa de `public_id` em colisão | `src/videos/videos.service.spec.ts` |
| `VideosService` | Integration (DB + MinIO + `valkey` reais, fila sob o prefixo de teste `bull-test` de `setup-queue-env.ts` — nenhum job é consumido pelo `video-worker` —, `UPLOAD_PART_SIZE_BYTES` reduzido a 5 MiB). Cobre: initiate → envio de 2 partes + cauda geradas em memória → complete grava `processing` e o job `process-{id}` existe na fila; abort apaga a linha e o multipart | `src/videos/videos.service.integration-spec.ts` |
| `VideosModule` | Unit: compilation test | `src/videos/videos.module.spec.ts` |

**Dependencies:** SI-03.2 (fila), SI-03.3 (storage), SI-03.4 (entidade).

**Acceptance criteria:**

- `POST /videos` com `{ filename: "a.mp4", mime_type: "video/mp4", size_bytes: 20000000 }` retorna `201` com `public_id` de 11 caracteres, `status: "draft"`, `part_size_bytes`, `part_count: 2` (com a parte padrão de 16 MiB) e `url_ttl_seconds`; a linha correspondente existe com `status = draft`.
- `POST /videos` com `mime_type: "application/pdf"` retorna `415` com `error: "UNSUPPORTED_MEDIA_TYPE"`; com `size_bytes: 10737418241` retorna `400` com `error: "UPLOAD_TOO_LARGE"`.
- Qualquer rota sem token retorna `401`; rotas sobre o `public_id` de vídeo de outro usuário retornam `404` com `error: "VIDEO_NOT_FOUND"`.
- `POST /videos/:publicId/upload/part-urls` com `part_numbers: [0]` retorna `400` com `error: "VALIDATION_ERROR"` (DTO, `≥ 1`, per `phase-02-auth/TD-06`); com número acima de `part_count` retorna `400` com `error: "INVALID_PART_NUMBER"` (regra de serviço).
- `PUT` de bytes nas URLs retornadas é aceito pelo storage, e `GET /videos/:publicId/upload/parts` lista essas partes com `part_number`, `size_bytes` e `etag`.
- `POST /videos/:publicId/upload/complete` com uma parte faltando retorna `409` com `error: "UPLOAD_INCOMPLETE"`, e o vídeo continua `draft`.
- `POST /videos/:publicId/upload/complete` com todas as partes retorna `202` com `status: "processing"`, e a fila `video-processing` passa a conter o job `process-{id}`.
- Um segundo `POST …/upload/complete` no mesmo vídeo retorna `409` com `error: "INVALID_VIDEO_STATUS"`, sem enfileirar outro job.
- `DELETE /videos/:publicId/upload` retorna `204`; a linha deixa de existir e o `UploadId` deixa de aparecer em `ListMultipartUploads`.

---

### SI-03.6 — Implementar sonda de mídia, allowlist de formatos e extração de thumbnail

**Description:** Encapsula as duas chamadas de FFmpeg do processamento (metadados e frame) e a política de entrada aceita. É assim que `ready` passa a significar "toca no navegador". O módulo é usado pelo worker (SI-03.7).

**Technical actions:**

1. Criar `src/media/media-probe.service.ts`. O método `probe(inputUrl)` executa `execFile('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', inputUrl])` com timeout e `maxBuffer` limitados, e retorna o JSON tipado. Saída não-zero ou JSON sem `format` → `UNREADABLE_MEDIA` (per `phase-03-videos/TD-08`).
2. Criar `src/media/media-allowlist.ts`, uma constante tipada única, e uma função `evaluateMedia(probe)` (per `phase-03-videos/TD-13` Decision + Note):
   - **Container:** MP4 é identificado por `format.tags.major_brand` dentro de uma lista de brands ISO-BMFF (`isom`, `iso2`–`iso6`, `mp41`, `mp42`, `avc1`, `dash`, `M4V `). WebM é identificado por `format.tags.doctype = webm`; quando o ffprobe não expõe `doctype`, o fallback são os codecs exclusivos de WebM sob `matroska,webm`.
   - **Codecs:** vídeo `h264`, `vp8`, `vp9`, `av1`; áudio `aac`, `mp3`, `opus`, `vorbis`.
   - **Retorno:** a função devolve `{ ok: true, metadata }` (`duration_seconds`, `width`, `height`, `container_format`, `video_codec`, `audio_codec`) ou `{ ok: false, failure_reason }`, com `UNSUPPORTED_CONTAINER`, `UNSUPPORTED_VIDEO_CODEC`, `UNSUPPORTED_AUDIO_CODEC` ou `NO_VIDEO_STREAM`.
3. Em `media-probe.service.ts`, implementar `extractThumbnail(inputUrl, atSeconds)`, que executa `execFile('ffmpeg', ['-ss', String(atSeconds), '-i', inputUrl, '-frames:v', '1', '-vf', "scale='min(640,iw)':-2", '-f', 'image2', '-c:v', 'mjpeg', 'pipe:1'], { encoding: 'buffer' })` e retorna o `Buffer` JPEG, com `atSeconds = min(1, duration/2)` (per `phase-03-videos/TD-08`).
4. Criar `src/media/media.module.ts`, que exporta `MediaProbeService`.
5. Versionar fixtures em `nestjs-project/test/fixtures/`, todas geradas por comandos `ffmpeg -f lavfi -i testsrc…` documentados em `test/fixtures/README.md` (per `phase-03-videos/TD-12`):
   - `sample.mp4` (~2s, 320×240, H.264/AAC, `-movflags +faststart`);
   - `sample.webm` (VP9/Opus);
   - `sample.mov` (brand QuickTime `qt  `);
   - `not-a-video.mp4` (bytes não-vídeo com extensão `.mp4`).

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `evaluateMedia` | Unit: matriz aceita/rejeita sobre objetos de probe (brands MP4, `qt  `, matroska sem `doctype` webm, cada codec fora da lista, áudio ausente aceito, sem stream de vídeo) | `src/media/media-allowlist.spec.ts` |
| `MediaProbeService` | Integration com `ffprobe`/`ffmpeg` reais sobre as fixtures, servidas por URL assinada do MinIO: `probe`, `evaluateMedia` e `extractThumbnail` | `src/media/media-probe.service.integration-spec.ts` |

**Dependencies:** SI-03.1 (ffmpeg na imagem), SI-03.3 (URL assinada interna para servir as fixtures nos testes).

**Acceptance criteria:**

- O probe de `sample.mp4` retorna `container_format: "mp4"`, `video_codec: "h264"`, `audio_codec: "aac"`, `width: 320`, `height: 240` e duração de aproximadamente 2s.
- `sample.webm` é aceito com `container_format: "webm"`, `video_codec: "vp9"` e `audio_codec: "opus"`.
- `sample.mov` é rejeitado com `UNSUPPORTED_CONTAINER`; `not-a-video.mp4` é rejeitado com `UNREADABLE_MEDIA`.
- `extractThumbnail` sobre `sample.mp4` retorna um JPEG (bytes iniciais `FF D8`) com no máximo 640 px de largura.
- Uma entrada lenta ou travada é interrompida pelo timeout do `execFile` em vez de bloquear o processo.

---

### SI-03.7 — Implementar o video-worker e o processamento do job process-video

**Description:** Entrega o contêiner separado do diagrama, o `video-worker`. Ele consome `process-video` e leva o vídeo de `processing` a `ready` (com duração, metadados e thumbnail) ou a `failed` (com motivo), e é o único consumidor da fila.

**Technical actions:**

1. Extrair a factory de opções do `TypeOrmModule.forRootAsync` de `src/app.module.ts` para `src/database/typeorm-options.factory.ts` (`autoLoadEntities: true`, `synchronize: false`) e consumi-la no `AppModule` e no `WorkerModule`. Assim os parâmetros de conexão ficam numa única factory sobre `databaseConfig` (per convenção herdada "never duplicated" da fase 01, `phase-01-configuracao-base/TD-04`).
2. Criar `src/worker/worker.module.ts`:
   - imports: `ConfigModule.forRoot` com o mesmo `load` e `validationSchema` da API, `TypeOrmModule.forRootAsync` com a factory acima, `TypeOrmModule.forFeature([Video])`, `QueueModule`, `StorageModule`, `MediaModule`;
   - sem controllers;
   - o entrypoint `src/worker.ts` chama `NestFactory.createApplicationContext(WorkerModule)` + `enableShutdownHooks()`.

   (per `phase-03-videos/TD-07`).
3. Criar `src/worker/video.processor.ts` (`@Processor(VIDEO_PROCESSING_QUEUE)` estendendo `WorkerHost`). Para `job.name === 'process-video'`, carrega o vídeo e ignora (retorna) se `status ≠ processing`. Em seguida:
   1. assina uma URL interna de `GetObject`;
   2. roda `probe` + `evaluateMedia`; se houver rejeição, grava `failed` com o `failure_reason` e lança `UnrecoverableError`;
   3. roda `extractThumbnail` e faz `putObject` em `videos/{id}/thumbnail.jpg` (`image/jpeg`);
   4. em uma transação, faz `UPDATE … SET status='ready', <metadados>, thumbnail_key WHERE id=:id AND status='processing'`.

   Um `@OnWorkerEvent('failed')` grava `failed` / `PROCESSING_FAILED` quando `job.attemptsMade >= job.opts.attempts`, guardado por `WHERE status='processing'` (per `phase-03-videos/TD-11` Decision + Note, `phase-03-videos/TD-08`, `phase-03-videos/TD-13`).
4. Criar `tsconfig.worker.json`, que estende `tsconfig.build.json` com `outDir: ./dist-worker`. Isso evita que o watch do worker e o da API apaguem e sobrescrevam o mesmo `dist/` com `deleteOutDir: true`. Também:
   - acrescentar a `package.json` os scripts `start:worker` (`node dist-worker/worker`) e `start:worker:dev` (`nest start --watch --entryFile worker --path tsconfig.worker.json`);
   - ignorar `dist-worker/` no `.gitignore` e no ESLint.
5. Adicionar o serviço `video-worker` em `nestjs-project/compose.yaml` (per `phase-03-videos/TD-07`, `phase-03-videos/TD-12` Note):
   - mesmo `build` (`Dockerfile.dev`) e mesmo bind mount `.:/home/node/app` da `nestjs-api`;
   - `command: ["npm", "run", "start:worker:dev"]`;
   - `depends_on` de `db`, `valkey` e `minio` com `service_healthy`;
   - sem portas publicadas.

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `WorkerModule` | Unit: compilation test (sem controllers, processor registrado) sob o prefixo de teste `bull-test` de `setup-queue-env.ts`, para que o `Worker` compilado não vire um segundo consumidor da fila do `video-worker` | `src/worker/worker.module.spec.ts` |
| `VideoProcessor` | Unit: o handler `failed` só grava `PROCESSING_FAILED` na última tentativa e nunca em `UnrecoverableError` já tratado; job de nome desconhecido é rejeitado | `src/worker/video.processor.spec.ts` |
| `VideoProcessor` | Integration (DB + MinIO + ffmpeg reais, `process(job)` invocado diretamente sem consumir a fila). Cobre: `sample.mp4` → `ready` com metadados e thumbnail; `not-a-video.mp4` → `failed` + `UnrecoverableError`; reentrega para vídeo `ready` não altera a linha | `src/worker/video.processor.integration-spec.ts` |

**Dependencies:** SI-03.2 (fila), SI-03.3 (storage), SI-03.4 (entidade), SI-03.6 (sonda de mídia).

**Acceptance criteria:**

- `docker compose up -d video-worker` sobe o serviço e `docker compose logs video-worker` mostra o contexto Nest inicializado, sem servidor HTTP.
- O processamento de um vídeo `processing` cujo original é `sample.mp4` termina com `status = ready`, `duration_seconds ≈ 2`, `width = 320`, `height = 240`, `container_format = mp4`, `video_codec = h264`, `audio_codec = aac` e `thumbnail_key = videos/{id}/thumbnail.jpg`.
- Depois disso, o objeto `videos/{id}/thumbnail.jpg` existe no bucket com `Content-Type: image/jpeg`.
- O processamento de `not-a-video.mp4` termina com `status = failed` e `failure_reason = UNREADABLE_MEDIA` na primeira tentativa, sem retry (`attemptsMade = 1`).
- Uma segunda entrega do mesmo job para um vídeo já `ready` não altera nenhuma coluna (o `updated_at` não muda).
- `npm run start:dev` (API) e `npm run start:worker:dev` (worker) rodando juntos não apagam um o build do outro: `dist/` e `dist-worker/` coexistem.

---

### SI-03.8 — Implementar a varredura de uploads abandonados e reenfileiramento

**Description:** Fecha as janelas de falha do upload e do enfileiramento: rascunhos esquecidos são abortados e apagados, e vídeos `processing` sem job vivo voltam à fila. O job roda de hora em hora no próprio worker.

**Technical actions:**

1. Criar `src/worker/videos-sweep.service.ts` com `sweep(now: Date)` (per `phase-03-videos/TD-11` Decision + Note, `phase-03-videos/TD-02`, `phase-03-videos/TD-03`):
   - **Rascunhos:** para cada vídeo `draft` com `created_at < now − 24h` (constante `ABANDONED_UPLOAD_TTL_HOURS = 24`), chama `abortMultipartUpload(storage_key, upload_id)` e apaga a linha.
   - **Vídeos em `processing`:** para cada um, faz `queue.getJob('process-{id}')`. Se o job não existe, enfileira `process-video` com o mesmo `jobId` e as mesmas opções. Se está em estado terminal (`completed` ou `failed`), primeiro faz `job.remove()`, porque um `jobId` ainda presente impede o novo `add`, e depois reenfileira.
2. Em `src/worker/video.processor.ts`, despachar `job.name === 'sweep-abandoned-uploads'` para `VideosSweepService.sweep(new Date())`.
3. Criar `src/worker/sweep.scheduler.ts`: no `onApplicationBootstrap` chama `queue.upsertJobScheduler('sweep-abandoned-uploads', { every: 3600000 }, { name: 'sweep-abandoned-uploads', data: {} })`. A chamada é idempotente por id. O scheduler é registrado em `WorkerModule` (per `phase-03-videos/TD-11`).

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideosSweepService` | Integration (DB + MinIO + `valkey` sob o prefixo de teste `bull-test` de `setup-queue-env.ts`). Cobre: rascunho de 25h → multipart abortado e linha apagada; rascunho de 1h mantido; `processing` sem job → job `process-{id}` criado; `processing` com job `failed` residual → removido e recriado; `processing` com job `waiting` → intocado | `src/worker/videos-sweep.service.integration-spec.ts` |
| `SweepScheduler` | Integration (`valkey` sob o prefixo de teste `bull-test` de `setup-queue-env.ts`): dois bootstraps resultam em um único scheduler | `src/worker/sweep.scheduler.integration-spec.ts` |

**Dependencies:** SI-03.7 — o worker, o processor e o `WorkerModule`.

**Acceptance criteria:**

- Um vídeo `draft` com `created_at` de 25h atrás deixa de existir depois da varredura, e o `UploadId` dele não aparece mais em `ListMultipartUploads`.
- Um vídeo `draft` com `created_at` de 1h atrás continua existindo depois da varredura, com o mesmo `upload_id`.
- Um vídeo `processing` sem job na fila ganha um job `process-{id}` depois da varredura e é levado a `ready` ou `failed` pelo worker.
- Um vídeo `processing` com job `process-{id}` ainda `waiting` ou `active` não ganha job duplicado.
- Com o `video-worker` rodando, `queue.getJobSchedulers()` lista exatamente um scheduler `sweep-abandoned-uploads` com `every = 3600000`, mesmo depois de reiniciar o serviço.

---

### SI-03.9 — Expor leitura do vídeo e URLs de reprodução e download

**Route:** GET /videos/:publicId, GET /videos/:publicId/playback-url, GET /videos/:publicId/download-url
**Test Specs:** see `nestjs-project/specs/videos-read.plan.md`
**Authorization:** Owner only; URLs apenas com `status = ready` (per `### Authorization Matrix`)

**Description:** Expõe ao dono o estado do ciclo `draft → processing → ready | failed` e as URLs assinadas de streaming progressivo (HTTP Range) e de download. Nenhum byte passa pela API.

**Technical actions:**

1. Em `src/videos/videos.service.ts`, implementar três métodos (per `phase-03-videos/TD-10` Decision + Revision 2026-12-17, `phase-03-videos/TD-04`):
   - `getOwnedVideo`: mesma consulta por dono de SI-03.5, com `VIDEO_NOT_FOUND` quando não acha;
   - `getPlaybackUrl`: lança `VIDEO_NOT_READY` se `status ≠ ready`; senão chama `presignGetObject(storage_key, PLAYBACK_URL_TTL_SECONDS, { audience: 'public' })`;
   - `getDownloadUrl`: igual ao anterior, acrescido de `contentDisposition` vindo de `buildContentDisposition(original_filename)`.

   As respostas incluem `expires_at = now + TTL`.
2. Criar `src/videos/content-disposition.util.ts` com `buildContentDisposition(filename)`. O resultado é `attachment; filename="<fallback ASCII com aspas e barras escapadas>"; filename*=UTF-8''<percent-encoded>` (RFC 6266), para nomes com acentos ou aspas.
3. Criar `src/videos/dto/video-response.dto.ts` e um mapper `Video → resposta snake_case` com os campos de `### API Contracts → GET /videos/:publicId`. O `thumbnail_url` é assinado com o cliente público só quando `status = ready` e `thumbnail_key` não é nulo; nos outros casos é `null`. `size_bytes` é convertido para número.
4. Em `src/videos/videos.controller.ts`, adicionar as três rotas `GET` com status `200`, mais `@ApiOperation` / `@ApiResponse` para `200`, `401`, `404` e `409` com o envelope herdado; depois, regenerar o `openapi.json` (per `openapi-docs-nestjs/TD-01` Revision 2026-05-12, `openapi-docs-nestjs/TD-02`).

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `buildContentDisposition` | Unit: nome ASCII, nome com acentos (`filename*`), nome com aspas e barra invertida | `src/videos/content-disposition.util.spec.ts` |
| `VideosService` (leitura) | Unit: `VIDEO_NOT_READY` para `draft`, `processing` e `failed`; `thumbnail_url` nulo fora de `ready` | `src/videos/videos.service.spec.ts` |
| `VideosService` (leitura) | Integration (DB + MinIO reais). Cobre: URL de playback com `Range: bytes=0-1023` → `206`; URL de download → header `Content-Disposition: attachment` com o nome original | `src/videos/videos.service.integration-spec.ts` |

**Dependencies:** SI-03.5 — `VideosService`, controller e consulta por dono.

**Acceptance criteria:**

- `GET /videos/:publicId` do dono retorna `200` com `status`, metadados e `failure_reason`; `thumbnail_url` é `null` enquanto o vídeo não está `ready`.
- `GET /videos/:publicId` de um vídeo `ready` retorna `thumbnail_url`, e um `GET` nessa URL responde `200` com `Content-Type: image/jpeg`.
- `GET /videos/:publicId/playback-url` de um vídeo `ready` retorna `200` com `url` e `expires_at`; um `GET` na `url` com `Range: bytes=0-1023` responde `206` com `Content-Range` e 1024 bytes.
- `GET /videos/:publicId/download-url` de um vídeo `ready` com `original_filename` `"Férias 2026.mp4"` retorna uma `url` cuja resposta traz `Content-Disposition: attachment` com `filename*=UTF-8''F%C3%A9rias%202026.mp4`.
- `GET /videos/:publicId/playback-url` ou `…/download-url` de um vídeo `processing` retorna `409` com `error: "VIDEO_NOT_READY"`.
- Qualquer dessas rotas, para o `public_id` de vídeo de outro usuário, retorna `404` com `error: "VIDEO_NOT_FOUND"`, idêntico ao de um id inexistente; sem token, retorna `401`.

---

### SI-03.10 — Verificar o fluxo ponta a ponta com o video-worker real

**Description:** Prova os entregáveis da fase com fila, worker e storage reais: upload multipart funcional, processamento automático, streaming funcionando e URL única. O e2e faz o papel do cliente contra o MinIO e o `video-worker` do Compose consome a fila, sem `WorkerModule` em processo, porque isso criaria dois consumidores competindo pela mesma fila e pelo mesmo banco.

**Technical actions:**

1. Criar `test/videos-flow.e2e-spec.ts`:
   - sobe a API em processo como em `test/auth.e2e-spec.ts`, reproduzindo pipes e filtros globais de `main.ts`;
   - cria um usuário confirmado com canal e obtém o `access_token` por `POST /auth/login`.
2. Cenário de sucesso:
   1. `POST /videos` com o tamanho de `test/fixtures/sample.mp4`;
   2. `POST …/upload/part-urls`;
   3. `PUT` dos bytes por `fetch` nas URLs assinadas;
   4. `POST …/upload/complete` → `202`;
   5. polling de `GET /videos/:publicId` a cada 500 ms até `ready`, com limite de 60 s;
   6. `GET …/playback-url` + requisição com `Range` → `206`;
   7. `GET …/download-url` → `Content-Disposition: attachment`.

   (per `phase-03-videos/TD-12` Decision + Note).
3. Cenário de falha multipart: um blob não-vídeo de 11 MiB, gerado em memória e declarado `video/mp4`, é enviado em 3 partes (parte de 5 MiB via `UPLOAD_PART_SIZE_BYTES=5242880` no setup do e2e), completado e acompanhado por polling até `failed` com `failure_reason = UNREADABLE_MEDIA` (per `phase-03-videos/TD-13`, `phase-03-videos/TD-12`).
4. Em `beforeAll`, checar que o `video-worker` está consumindo, verificando a existência do scheduler `sweep-abandoned-uploads` na fila. Se não estiver, falhar com a mensagem `"video-worker não está rodando — docker compose up -d video-worker"`. Também definir `testTimeout` adequado em `test/jest-e2e.json` ou por suíte.

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| Fluxo upload → processamento → streaming/download | E2E (supertest + MinIO + `valkey` + `video-worker` reais) | `test/videos-flow.e2e-spec.ts` |

**Dependencies:** SI-03.7 (worker no Compose), SI-03.8 (scheduler usado como sinal de worker vivo), SI-03.9 (rotas de leitura e URLs).

**Acceptance criteria:**

- Um `sample.mp4` enviado pelo fluxo multipart chega a `status: "ready"` em até 60 s, sem nenhuma chamada além das HTTP do cliente; o banco reflete o ciclo `draft → processing → ready`.
- O vídeo `ready` tem `public_id` de 11 caracteres, distinto do de qualquer outro vídeo criado na suíte.
- A URL de playback do vídeo `ready` responde a uma requisição parcial (`Range`) com `206`, sem exigir o download completo.
- A URL de download do vídeo `ready` responde com `Content-Disposition: attachment` e o nome original do arquivo.
- Um upload de 3 partes de conteúdo não-vídeo chega a `status: "failed"` com `failure_reason: "UNREADABLE_MEDIA"`.
- Com o `video-worker` parado, a suíte falha logo no `beforeAll` com a mensagem que manda subir o serviço, em vez de esperar o timeout do polling.

---

### SI-03.11 — Atualizar CLAUDE.md (raiz e nestjs-project) com a seção de vídeos

**Description:** Registra na documentação de agentes e desenvolvedores a arquitetura e a operação entregues na fase: módulos, endpoints, fila e worker, storage e variáveis de ambiente. Assim as próximas fases e tarefas partem do estado real.

**Technical actions:**

1. Em `CLAUDE.md` (raiz), na seção `## Architecture (C4 Container Diagram)`, trocar `**Message Queue** (TBD)` por `**Message Queue** (Valkey + BullMQ)`. Também citar o serviço `video-worker` (mesmo código, segundo entrypoint) e o MinIO local como Object Storage (per `phase-03-videos/TD-01`, `phase-03-videos/TD-07`, `phase-03-videos/TD-06`).
2. Em `nestjs-project/CLAUDE.md`, criar a seção de vídeos com:
   - os módulos `videos`, `storage`, `queue`, `media` e `worker`, e o papel de cada um;
   - os endpoints de `/videos`, só do dono;
   - a fila `video-processing` (jobs `process-video` e `sweep-abandoned-uploads`);
   - o worker (`video-worker`, `npm run start:worker:dev`, `dist-worker/`).
3. Em `nestjs-project/CLAUDE.md`, documentar a operação:
   - serviços `valkey`, `minio` e `video-worker` na lista de Services, com as checagens de readiness;
   - storage: `S3_ENDPOINT` (interno, `http://minio:9000`, I/O) vs `S3_PUBLIC_ENDPOINT` (visto pelo navegador, só para assinar URLs);
   - as novas chaves `S3_*`, `UPLOAD_*`, `PLAYBACK_URL_TTL_SECONDS`, `REDIS_*` e `QUEUE_PREFIX`;
   - `npm test` usa `QUEUE_PREFIX=bull-test`, e o `npm run test:e2e` exige o `video-worker` rodando.

**Tests:** _(empty — Docs)_

**Dependencies:** SI-03.10 — documenta o estado final validado pelo e2e.

**Acceptance criteria:**

- `CLAUDE.md` (raiz) não contém mais `Message Queue** (TBD)` e cita Valkey/BullMQ, `video-worker` e MinIO.
- `nestjs-project/CLAUDE.md` lista `valkey`, `minio` e `video-worker` com comandos de verificação de readiness.
- `nestjs-project/CLAUDE.md` explica a diferença entre `S3_ENDPOINT` e `S3_PUBLIC_ENDPOINT` e lista todas as chaves novas de `.env.example`.
- `nestjs-project/CLAUDE.md` informa que `npm run test:e2e` exige `docker compose up -d video-worker` e que `npm test` isola a fila com `QUEUE_PREFIX`.

---

## Technical Specifications

### Data Model

#### Video

Table `videos`. Entity `Video` in `src/videos/entities/video.entity.ts`. Column names are snake_case, following the existing `channels` / `users` tables.

| Field | Type | Constraints |
|-------|------|-------------|
| id | uuid | PK, generated. Internal id; also the storage prefix (per phase-03-videos/TD-05) |
| public_id | varchar(11) | unique, not null. Random 64-bit id, base64url, 11 chars, generated with `node:crypto` when the draft is created (per phase-03-videos/TD-09) |
| channel_id | uuid | FK → `channels.id`, not null, `ON DELETE CASCADE` |
| title | varchar(100) | not null. Defaults to the original filename without its extension, truncated to 100 chars. Editing belongs to Phase 04 |
| original_filename | varchar(255) | not null. Declared at initiate; used for the download `content-disposition` (per phase-03-videos/TD-10) |
| mime_type | varchar(127) | not null. Declared at initiate and must match `video/*` (coarse check, per phase-03-videos/TD-13) |
| size_bytes | bigint | not null, `> 0` and `≤ UPLOAD_MAX_BYTES` (per phase-03-videos/TD-02). Mapped to `string` in TypeScript (pg `int8`) and converted at the service boundary |
| status | enum `videos_status_enum` (`draft`, `processing`, `ready`, `failed`) | not null, default `draft` (per phase-03-videos/TD-11) |
| storage_key | varchar(255) | not null. `videos/{id}/original` (per phase-03-videos/TD-05) |
| upload_id | varchar(1024) | nullable. S3 multipart `UploadId`; set at initiate, cleared (`NULL`) after a successful `complete` (per phase-03-videos/TD-02) |
| part_size_bytes | integer | not null. Server-dictated part size captured at initiate from `UPLOAD_PART_SIZE_BYTES` (per phase-03-videos/TD-02) |
| part_count | integer | not null. `ceil(size_bytes / part_size_bytes)`, `≤ 10000` |
| thumbnail_key | varchar(255) | nullable. `videos/{id}/thumbnail.jpg`, set when processing succeeds (per phase-03-videos/TD-05) |
| duration_seconds | numeric(12,3) | nullable. From ffprobe `format.duration` (per phase-03-videos/TD-08) |
| width | integer | nullable. From the first video stream |
| height | integer | nullable. From the first video stream |
| container_format | varchar(16) | nullable. Normalized allowlist value: `mp4` or `webm` (per phase-03-videos/TD-13) |
| video_codec | varchar(32) | nullable. ffprobe `codec_name` of the video stream (e.g. `h264`, `vp9`, `av1`) |
| audio_codec | varchar(32) | nullable. ffprobe `codec_name` of the first audio stream, `NULL` when the file has no audio |
| failure_reason | varchar(64) | nullable. Machine code from the Error Catalog's worker failure reasons; set only with `status = failed` |
| created_at | timestamptz | default now() (`@CreateDateColumn`) |
| updated_at | timestamptz | default now() (`@UpdateDateColumn`) |

**Relations:** `Channel` has many `Video` (one-to-many); `Video.channel` is `@ManyToOne(() => Channel)` with `@JoinColumn({ name: 'channel_id' })`. `Channel` is not given an inverse side in this phase.
**Indexes:** unique on `public_id`; btree on `channel_id`; btree on `(status, created_at)`, used by the abandoned-upload sweep (per phase-03-videos/TD-11).
**Migration:** one TypeORM migration in `src/database/migrations/` creates the enum type `videos_status_enum` (TypeORM default name `<table>_<column>_enum`) and the `videos` table. It is applied with `npm run migration:run`. `synchronize` stays off. The migration follows the existing `CreateUsersAndChannels` / `CreateAuthTokens` style.
**Status transitions** (per phase-03-videos/TD-11 Decision + Note): `draft → processing` (API `complete`, guarded by `WHERE status = 'draft'`), `processing → ready` and `processing → failed` (worker, guarded by `WHERE status = 'processing'`). `failed` is terminal in Phase 03. Abandoned `draft` rows are deleted by the sweep, not transitioned.

### API Contracts

Backend tier only (`nestjs-project`). The BFF tier and the browser-side part-upload loop are the contract for the phase that builds the screens (per phase-03-videos/TD-02 Revision 2026-12-17, AMB-2). All endpoints:

- require `Authorization: Bearer <access_token>`, enforced by the inherited global `JwtAuthGuard` (per phase-02-auth/TD-02 Note), and none is `@Public()`;
- are scoped to the caller's channel;
- address videos by `public_id` (per phase-03-videos/TD-09);
- use snake_case JSON fields, like the existing auth endpoints.

Errors use the inherited envelope `{ statusCode, error, message }` (per phase-02-auth/TD-07). Every endpoint gets explicit `@ApiOperation` / `@ApiResponse` decorators (per openapi-docs-nestjs/TD-01 Revision 2026-05-12). A non-owner and a non-existent `public_id` produce the same 404, so existence is not revealed (per phase-03-videos/TD-10 Revision 2026-12-17).

#### POST /videos (SI-03.5)

Creates the draft (`status = draft`) and starts the S3 multipart upload (per phase-03-videos/TD-02, phase-03-videos/TD-11). No bytes pass through the API.

**Request headers:**
- Authorization: Bearer <access_token>
- Content-Type: application/json

**Request body:**
- filename: string, required — 1–255 characters
- mime_type: string, required — must start with `video/` (coarse check, per phase-03-videos/TD-13)
- size_bytes: integer, required — `≥ 1` and `≤ UPLOAD_MAX_BYTES` (10 GiB default, per phase-03-videos/TD-02)

**Response 201:**
- public_id: string (11 chars, base64url)
- status: `"draft"`
- part_size_bytes: integer (server-dictated, `UPLOAD_PART_SIZE_BYTES`)
- part_count: integer
- url_ttl_seconds: integer (`UPLOAD_URL_TTL_SECONDS`)

**Error responses:**
- 401 (guard): missing or invalid access token
- 415 UNSUPPORTED_MEDIA_TYPE: `mime_type` does not start with `video/`
- 400 UPLOAD_TOO_LARGE: `size_bytes` exceeds `UPLOAD_MAX_BYTES`
- 400 VALIDATION_ERROR: body fails DTO validation

---

#### POST /videos/:publicId/upload/part-urls (SI-03.5)

Issues presigned `UploadPart` URLs on demand, in batches, signed on the **public** S3 client (per phase-03-videos/TD-02, phase-03-videos/TD-04).

**Request headers:**
- Authorization: Bearer <access_token>
- Content-Type: application/json

**Request body:**
- part_numbers: integer[], required — 1 to 100 unique items, each in `1..part_count`

**Response 200:**
- urls: `{ part_number: integer, url: string }[]`, in the requested order
- expires_at: string (ISO-8601) — now + `UPLOAD_URL_TTL_SECONDS`

**Error responses:**
- 401 (guard): missing or invalid access token
- 404 VIDEO_NOT_FOUND: unknown `publicId` or not owned by the caller
- 409 INVALID_VIDEO_STATUS: video is not `draft`
- 400 INVALID_PART_NUMBER: a part number is outside `1..part_count`
- 400 VALIDATION_ERROR: body fails DTO validation

---

#### GET /videos/:publicId/upload/parts (SI-03.5)

Resume support: lists the parts already stored, backed by `ListParts` with pagination (per phase-03-videos/TD-02).

**Request headers:**
- Authorization: Bearer <access_token>

**Response 200:**
- parts: `{ part_number: integer, size_bytes: integer, etag: string }[]`, ascending by `part_number`

**Error responses:**
- 401 (guard): missing or invalid access token
- 404 VIDEO_NOT_FOUND: unknown `publicId` or not owned by the caller
- 409 INVALID_VIDEO_STATUS: video is not `draft`

---

#### POST /videos/:publicId/upload/complete (SI-03.5)

Client-driven completion and processing trigger (per phase-03-videos/TD-03):

1. The server builds the part list from `ListParts`. It does not trust a client list (per phase-03-videos/TD-02).
2. It requires parts `1..part_count` to be present and the summed size to equal `size_bytes`.
3. It calls `CompleteMultipartUpload` and sets `upload_id = NULL`.
4. It sets `draft → processing`, guarded by `WHERE status = 'draft'`.
5. It enqueues `process-video` with `jobId = process-{videoId}` (per phase-03-videos/TD-11).

**Request headers:**
- Authorization: Bearer <access_token>

**Request body:** none.

**Response 202:**
- public_id: string
- status: `"processing"`

**Error responses:**
- 401 (guard): missing or invalid access token
- 404 VIDEO_NOT_FOUND: unknown `publicId` or not owned by the caller
- 409 INVALID_VIDEO_STATUS: video is not `draft`
- 409 UPLOAD_INCOMPLETE: a part in `1..part_count` is missing, or the summed part size differs from `size_bytes`

---

#### DELETE /videos/:publicId/upload (SI-03.5)

Explicit abort: `AbortMultipartUpload`, then delete the draft row (per phase-03-videos/TD-02).

**Request headers:**
- Authorization: Bearer <access_token>

**Response 204:** No content.

**Error responses:**
- 401 (guard): missing or invalid access token
- 404 VIDEO_NOT_FOUND: unknown `publicId` or not owned by the caller
- 409 INVALID_VIDEO_STATUS: video is not `draft`

---

#### GET /videos/:publicId (SI-03.9)

Owner view of the video and its processing state. This is how the cycle `draft → processing → ready | failed` is observed (per phase-03-videos/TD-11).

**Request headers:**
- Authorization: Bearer <access_token>

**Response 200:**
- public_id: string
- title: string
- original_filename: string
- mime_type: string
- size_bytes: integer
- status: `"draft" | "processing" | "ready" | "failed"`
- duration_seconds: number | null
- width: integer | null
- height: integer | null
- container_format: string | null
- video_codec: string | null
- audio_codec: string | null
- failure_reason: string | null
- thumbnail_url: string | null — presigned `GetObject` on the public client, `PLAYBACK_URL_TTL_SECONDS`; present only when `status = ready` (per phase-03-videos/TD-10)
- created_at: string (ISO-8601)
- updated_at: string (ISO-8601)

**Error responses:**
- 401 (guard): missing or invalid access token
- 404 VIDEO_NOT_FOUND: unknown `publicId` or not owned by the caller

---

#### GET /videos/:publicId/playback-url (SI-03.9)

Presigned `GetObject` on the public client, with no response overrides. The browser plays it progressively through HTTP Range / `206` straight from storage (per phase-03-videos/TD-10).

**Request headers:**
- Authorization: Bearer <access_token>

**Response 200:**
- url: string
- expires_at: string (ISO-8601) — now + `PLAYBACK_URL_TTL_SECONDS`

**Error responses:**
- 401 (guard): missing or invalid access token
- 404 VIDEO_NOT_FOUND: unknown `publicId` or not owned by the caller
- 409 VIDEO_NOT_READY: `status ≠ ready`

---

#### GET /videos/:publicId/download-url (SI-03.9)

Same primitive as playback, plus a signed `ResponseContentDisposition: attachment; filename="{original_filename}"` (RFC 6266 / `filename*=UTF-8''…` for non-ASCII) (per phase-03-videos/TD-10).

**Request headers:**
- Authorization: Bearer <access_token>

**Response 200:**
- url: string
- expires_at: string (ISO-8601)

**Error responses:**
- 401 (guard): missing or invalid access token
- 404 VIDEO_NOT_FOUND: unknown `publicId` or not owned by the caller
- 409 VIDEO_NOT_READY: `status ≠ ready`

---

#### Validation Rules — videos

- `filename`: required, string, trimmed, 1–255 characters
- `mime_type`: required, string; the `video/` prefix is enforced by the service as a domain error (415), not by the DTO, so the error code is stable
- `size_bytes`: required, integer `≥ 1`; the upper bound is enforced by the service against `UPLOAD_MAX_BYTES` (domain error 400 UPLOAD_TOO_LARGE)
- `part_numbers`: required, array of 1–100 unique integers `≥ 1`; the upper bound `part_count` is enforced by the service (400 INVALID_PART_NUMBER)
- `:publicId`: path parameter matching `^[A-Za-z0-9_-]{11}$`; anything else gives 404 VIDEO_NOT_FOUND (same as unknown)

### Authorization Matrix

**Owner** means `videos.channel_id` = the id of the channel whose `user_id` = the JWT `sub` (per phase-03-videos/TD-10 Revision 2026-12-17). The ownership check happens in the service query (`WHERE public_id = :publicId AND channel_id = :callerChannelId`), so a non-owner is indistinguishable from "not found". Wider access by visibility (public / unlisted) comes in Phases 04/05.

| Endpoint | Anonymous | Authenticated (non-owner) | Owner |
|----------|-----------|---------------------------|-------|
| POST /videos | ✗ 401 | ✓ (creates in own channel) | ✓ |
| POST /videos/:publicId/upload/part-urls | ✗ 401 | ✗ 404 | ✓ |
| GET /videos/:publicId/upload/parts | ✗ 401 | ✗ 404 | ✓ |
| POST /videos/:publicId/upload/complete | ✗ 401 | ✗ 404 | ✓ |
| DELETE /videos/:publicId/upload | ✗ 401 | ✗ 404 | ✓ |
| GET /videos/:publicId | ✗ 401 | ✗ 404 | ✓ |
| GET /videos/:publicId/playback-url | ✗ 401 | ✗ 404 | ✓ (only `status = ready`) |
| GET /videos/:publicId/download-url | ✗ 401 | ✗ 404 | ✓ (only `status = ready`) |

Presigned URLs are bearer capabilities, limited by their TTL (`UPLOAD_URL_TTL_SECONDS` / `PLAYBACK_URL_TTL_SECONDS`, per phase-03-videos/TD-04). The bucket stays private, with no public policy (per phase-03-videos/TD-05).

### Error Catalog

HTTP errors are `DomainException` subclasses in `src/common/exceptions/domain.exception.ts` (or a `videos`-local exceptions file that extends the same base). They are mapped by the inherited `DomainExceptionFilter` to `{ statusCode, error, message }` (per phase-02-auth/TD-07).

| errorCode | HTTP | Trigger |
|-----------|------|---------|
| VIDEO_NOT_FOUND | 404 | `publicId` unknown, malformed, or owned by another channel |
| UNSUPPORTED_MEDIA_TYPE | 415 | Initiate with `mime_type` not starting with `video/` (per phase-03-videos/TD-13) |
| UPLOAD_TOO_LARGE | 400 | Initiate with `size_bytes > UPLOAD_MAX_BYTES` (per phase-03-videos/TD-02) |
| INVALID_PART_NUMBER | 400 | Part-URL request with a part number outside `1..part_count` |
| INVALID_VIDEO_STATUS | 409 | Upload operation (part-urls, parts, complete, abort) on a video that is not `draft` |
| UPLOAD_INCOMPLETE | 409 | `complete` when a part in `1..part_count` is missing or the summed size ≠ `size_bytes` (per phase-03-videos/TD-02) |
| VIDEO_NOT_READY | 409 | Playback/download URL requested while `status ≠ ready` (per phase-03-videos/TD-10) |

**Worker failure reasons.** These are not HTTP errors. They are stored in `videos.failure_reason` when the worker sets `status = failed`, and exposed read-only through `GET /videos/:publicId`.

| failure_reason | Retry | Trigger |
|----------------|-------|---------|
| UNSUPPORTED_CONTAINER | none (`UnrecoverableError`) | Container is not MP4 (allowed ISO-BMFF `major_brand`) or WebM (`doctype = webm`). QuickTime `qt  ` and Matroska are rejected (per phase-03-videos/TD-13 Note) |
| UNSUPPORTED_VIDEO_CODEC | none (`UnrecoverableError`) | Video stream codec is not `h264`, `vp8`, `vp9` or `av1` (per phase-03-videos/TD-13) |
| UNSUPPORTED_AUDIO_CODEC | none (`UnrecoverableError`) | An audio stream's codec is not `aac`, `mp3`, `opus` or `vorbis` (per phase-03-videos/TD-13) |
| NO_VIDEO_STREAM | none (`UnrecoverableError`) | ffprobe finds no video stream (per phase-03-videos/TD-11) |
| UNREADABLE_MEDIA | none (`UnrecoverableError`) | ffprobe exits non-zero, or its output has no parsable `format` (per phase-03-videos/TD-11) |
| PROCESSING_FAILED | 3 attempts, exponential backoff | Transient failure (storage, DB, network, ffmpeg timeout) still failing after the last attempt (per phase-03-videos/TD-11) |

### Events/Messages

One BullMQ queue, `video-processing`, on the `valkey` Compose service (`REDIS_HOST` / `REDIS_PORT`, per phase-03-videos/TD-01 Decision + Note, phase-03-videos/TD-04). The API registers the queue as **producer only**. The only consumer is the `video-worker` Compose service, which runs the same codebase through a second entrypoint (per phase-03-videos/TD-07). The queue's two job names are below.

#### process-video

**Payload:**

```json
{ "videoId": "uuid" }
```

**Producer:** `VideosService.completeUpload` via `@InjectQueue('video-processing')` (per phase-03-videos/TD-03). It is also re-enqueued by the `sweep-abandoned-uploads` handler for `processing` videos with no live job (per phase-03-videos/TD-11).
**Consumer:** `VideoProcessor` (`@Processor('video-processing')` extending `WorkerHost`, per phase-03-videos/TD-01), in the `video-worker` app context. It runs these steps:
1. Presign an internal-client `GetObject` URL.
2. Run `ffprobe -v error -print_format json -show_format -show_streams <url>` with `execFile` (per phase-03-videos/TD-08).
3. Check the input against the allowlist (per phase-03-videos/TD-13).
4. Run `ffmpeg -ss <t> -i <url> -frames:v 1 -vf scale=640:-2 -f image2 -c:v mjpeg pipe:1`, with `t = min(1, duration/2)` seconds.
5. `PutObject` the result to `videos/{id}/thumbnail.jpg` (`ContentType: image/jpeg`).
6. In one transaction, set `processing → ready` with the metadata and `thumbnail_key`, guarded by `WHERE status = 'processing'`.

**Trigger:** a successful `POST /videos/:publicId/upload/complete`.
**Job options:**
- `jobId: process-{videoId}` (no `:`), for idempotent enqueue;
- `attempts: 3`, `backoff: { type: 'exponential', delay: 30000 }`;
- allowlist and parse failures throw `UnrecoverableError`;
- on the final failure (`UnrecoverableError`, or `attemptsMade ≥ attempts`), the worker sets `processing → failed` with the `failure_reason` from the Error Catalog, guarded by `WHERE status = 'processing'`;

(per phase-03-videos/TD-11 Decision + Note).

**Delivery semantics:** at-least-once. Duplicate deliveries are harmless because of the `WHERE status = 'processing'` guard, and stalled jobs from a worker crash are re-queued by BullMQ's stalled-job check (per phase-03-videos/TD-11).

#### sweep-abandoned-uploads

**Payload:**

```json
{}
```

**Producer:** BullMQ job scheduler `upsertJobScheduler('sweep-abandoned-uploads', { every: 3600000 }, { name: 'sweep-abandoned-uploads' })`. The `video-worker` upserts it at bootstrap, and the call is idempotent by scheduler id (per phase-03-videos/TD-11).
**Consumer:** `VideoProcessor` (dispatch by `job.name`). It does two things:
1. For `draft` videos with `created_at < now - 24h`, it calls `AbortMultipartUpload` (ignoring `NoSuchUpload`) and deletes the row.
2. For `processing` videos whose `process-{videoId}` job is absent or in a terminal state, it re-enqueues `process-video` with the same `jobId`.

**Trigger:** hourly.
**Delivery semantics:** at-least-once, idempotent by construction. Abort plus delete is safe to repeat, and re-enqueue is deduplicated by `jobId`. Storage-side backstops are MinIO's stale-upload expiry (24h, locally) and the S3 lifecycle rule `AbortIncompleteMultipartUpload` (1 day, production — infrastructure-provisioned, not in this phase's code) (per phase-03-videos/TD-02, phase-03-videos/TD-05).

---

<!-- phase-a-complete -->

## Dependency Map

```
SI-03.1 (root — valkey, minio, ffmpeg, env)
└── SI-03.2 — depends on SI-03.1 (valkey e chaves no .env antes da config e do módulo de fila)
    └── SI-03.3 — depends on SI-03.2 (storageConfig antes dos clientes S3)
        ├── SI-03.5 — depends on SI-03.2 + SI-03.3 + SI-03.4 (fila, storage e entidade antes dos endpoints de upload)
        │   └── SI-03.9 — depends on SI-03.5 (VideosService e consulta por dono antes das rotas de leitura)
        └── SI-03.6 — depends on SI-03.1 + SI-03.3 (ffmpeg na imagem; URL assinada para servir fixtures)
            └── SI-03.7 — depends on SI-03.2 + SI-03.3 + SI-03.4 + SI-03.6 (worker usa fila, storage, entidade e sonda)
                └── SI-03.8 — depends on SI-03.7 (varredura roda no processor e no WorkerModule)
SI-03.4 (root, independent — entidade Video + migração; usa só db/channels existentes)
SI-03.10 — depends on SI-03.7 + SI-03.8 + SI-03.9 (worker real consumindo, scheduler como sinal de vida, rotas de leitura)
└── SI-03.11 — depends on SI-03.10 (documenta o estado final validado pelo e2e)
```

---

## Deliverables

- [ ] SI-03.1 — Infra: subir valkey, minio e ffmpeg no ambiente Docker
- [ ] SI-03.2 — Configurar namespaces de storage e fila e registrar o módulo de fila
- [ ] SI-03.3 — Implementar StorageModule com clientes S3 interno e público
- [ ] SI-03.4 — Criar entidade Video, migração e gerador de public_id
- [ ] SI-03.5 — Expor endpoints de upload multipart (initiate, part-urls, parts, complete, abort)
- [ ] SI-03.6 — Implementar sonda de mídia, allowlist de formatos e extração de thumbnail
- [ ] SI-03.7 — Implementar o video-worker e o processamento do job process-video
- [ ] SI-03.8 — Implementar a varredura de uploads abandonados e reenfileiramento
- [ ] SI-03.9 — Expor leitura do vídeo e URLs de reprodução e download
- [ ] SI-03.10 — Verificar o fluxo ponta a ponta com o video-worker real
- [ ] SI-03.11 — Atualizar CLAUDE.md (raiz e nestjs-project) com a seção de vídeos

**Full test suites:**

- [ ] Infra healthy (`cd nestjs-project && docker compose up -d && docker compose ps` — `db`, `valkey`, `minio` healthy; `video-worker` running)
- [ ] Migrations applied (`cd nestjs-project && docker compose exec nestjs-api npm run migration:run`)
- [ ] Backend tests pass (`cd nestjs-project && docker compose exec nestjs-api npm test -- --runInBand`)
- [ ] E2E tests pass (`cd nestjs-project && docker compose exec nestjs-api npm run test:e2e`) — requires `video-worker` running
- [ ] Type/compilation checks pass (`cd nestjs-project && docker compose exec nestjs-api npx tsc --noEmit`)
- [ ] Lint passes (`cd nestjs-project && docker compose exec nestjs-api npm run lint`)
- [ ] Project builds successfully (`cd nestjs-project && docker compose exec nestjs-api npm run build`)
