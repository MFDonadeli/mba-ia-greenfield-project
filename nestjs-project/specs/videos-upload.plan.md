---
subproject: backend
runner: jest+supertest
scope: phase-03-videos
si: SI-03.5
target_file: test/videos-upload.e2e-spec.ts
---

# Upload multipart de vídeos — Test Plan

## Application Overview

Os cinco endpoints de upload resumível de `/videos` implementam o fluxo em que os bytes do vídeo vão direto ao object storage (MinIO em dev/teste), sem passar pela API:

1. `POST /videos` pré-cadastra o vídeo como `draft` e abre um multipart upload S3.
2. `POST /videos/:publicId/upload/part-urls` emite, em lotes, URLs pré-assinadas de `UploadPart`.
3. `GET /videos/:publicId/upload/parts` lista as partes já armazenadas, para retomada.
4. `POST /videos/:publicId/upload/complete` confere as partes pelo próprio servidor, conclui o multipart, leva o vídeo a `processing` e enfileira `process-video` com `jobId = process-{videoId}`.
5. `DELETE /videos/:publicId/upload` aborta o multipart e apaga o rascunho.

Todas as rotas exigem JWT, pelo `JwtAuthGuard` global herdado. As operações sobre `:publicId` são restritas ao dono: quem não é dono recebe `404 VIDEO_NOT_FOUND`, idêntico ao de um id inexistente. Os erros usam o envelope `{ statusCode, error, message }`.

## Test Scenarios

### 1. Iniciar upload (POST /videos)

**Setup:**
- Antes da suíte:
  - bootstrap de `AppModule` via `Test.createTestingModule(...).compile()`, reproduzindo pipes e filtros globais de `main.ts` como em `test/auth.e2e-spec.ts`;
  - `setupFiles` do e2e (`dotenv/config` + `src/test/setup-storage-env.ts`). O prefixo da fila fica no default `bull` e esta suíte **não** sobrescreve `UPLOAD_PART_SIZE_BYTES`, ou seja, usa o default de 16 MiB.
- Em `beforeEach`:
  - `cleanAllTables(dataSource)`;
  - cria dois usuários confirmados, A (dono) e B (não-dono), cada um com seu canal, e obtém os `access_token` via `POST /auth/login`.
- Em `afterAll`: `app.close()`.

#### 1.1. iniciar-upload-cria-rascunho

**Covers AC:** #1
**Source:** auto
**Last sync:** 2026-12-17T23:47:16Z

**Steps:**
  1. POST /videos com token de A e body `{ "filename": "a.mp4", "mime_type": "video/mp4", "size_bytes": 20000000 }`
    - expect: status `201`
    - expect: `public_id` casa `^[A-Za-z0-9_-]{11}$`
    - expect: body com `status: "draft"`, `part_size_bytes: 16777216`, `part_count: 2` e `url_ttl_seconds` inteiro positivo
  2. Consulta `videos` por `public_id`
    - expect: linha existe com `status = 'draft'`, `title = 'a'`, `original_filename = 'a.mp4'`, `size_bytes = '20000000'`, `upload_id` não nulo, `storage_key = 'videos/{id}/original'` e `channel_id` = canal de A

#### 1.2. iniciar-upload-rejeita-entrada-invalida

**Covers AC:** #2
**Source:** auto
**Last sync:** 2026-12-17T23:47:16Z

**Steps:**
  1. POST /videos com token de A e `mime_type: "application/pdf"` (demais campos válidos)
    - expect: status `415`, `error: "UNSUPPORTED_MEDIA_TYPE"`
  2. POST /videos com token de A e `size_bytes: 10737418241`
    - expect: status `400`, `error: "UPLOAD_TOO_LARGE"`
  3. POST /videos com token de A e body sem `filename` (wiring do `ValidationPipe`)
    - expect: status `400`, `error: "VALIDATION_ERROR"`
  4. Conta as linhas de `videos`
    - expect: nenhuma linha criada pelas três requisições

### 2. Autorização das rotas de upload

**Setup:** igual ao grupo 1. Além disso, A inicia um upload (`size_bytes: 1048576`, `video/mp4`) e guarda o `public_id`.

#### 2.1. rotas-de-upload-sem-token-retornam-401

**Covers AC:** #3
**Source:** auto
**Last sync:** 2026-12-17T23:47:16Z

**Steps:**
  1. Chama, sem header `Authorization`: POST /videos; POST /videos/:publicId/upload/part-urls; GET /videos/:publicId/upload/parts; POST /videos/:publicId/upload/complete; DELETE /videos/:publicId/upload
    - expect: todas retornam `401`

#### 2.2. rotas-de-upload-de-outro-usuario-retornam-404

**Covers AC:** #3
**Source:** auto
**Last sync:** 2026-12-17T23:47:16Z

**Steps:**
  1. Com token de B, chama as quatro rotas sobre o `public_id` de A: part-urls com `{ "part_numbers": [1] }`; parts; complete; DELETE upload
    - expect: todas retornam `404` com `error: "VIDEO_NOT_FOUND"`
  2. Com token de A, chama GET /videos/AAAAAAAAAAA/upload/parts (id inexistente) e GET /videos/abc/upload/parts (formato inválido)
    - expect: ambas retornam `404` com `error: "VIDEO_NOT_FOUND"`, com o mesmo corpo da resposta ao não-dono, exceto o `message`, se ele citar o id
  3. Consulta o vídeo de A
    - expect: continua `draft`, com o mesmo `upload_id`

### 3. Emitir URLs de partes, enviar e listar

**Setup:** igual ao grupo 1. Além disso, A inicia um upload com `size_bytes: 16778240` (16 MiB + 1 KiB), o que resulta em `part_count: 2`.

#### 3.1. part-urls-rejeita-numero-de-parte-invalido

**Covers AC:** #4
**Source:** auto
**Last sync:** 2026-12-17T23:47:16Z

**Steps:**
  1. POST /videos/:publicId/upload/part-urls com token de A e `{ "part_numbers": [0] }`
    - expect: status `400`, `error: "INVALID_PART_NUMBER"` ou `"VALIDATION_ERROR"` (o DTO exige `≥ 1`; aceitar o código que o DTO emitir)
  2. POST …/upload/part-urls com `{ "part_numbers": [3] }` (acima de `part_count`)
    - expect: status `400`, `error: "INVALID_PART_NUMBER"`

#### 3.2. partes-enviadas-aparecem-na-listagem

**Covers AC:** #5
**Source:** auto
**Last sync:** 2026-12-17T23:47:16Z

**Steps:**
  1. POST …/upload/part-urls com token de A e `{ "part_numbers": [1, 2] }`
    - expect: status `200`; `urls` com 2 itens na ordem pedida, cada um com `part_number` e `url` apontando para `S3_ENDPOINT`
    - expect: `expires_at` em ISO-8601, no futuro
  2. `fetch(url, { method: 'PUT', body })` da parte 1 (buffer de 16 MiB) e da parte 2 (buffer de 1 KiB), sem headers de checksum
    - expect: as duas respostas do storage são `200` com header `ETag`
  3. GET /videos/:publicId/upload/parts com token de A
    - expect: status `200`
    - expect: `parts` = `[{ part_number: 1, size_bytes: 16777216, etag }, { part_number: 2, size_bytes: 1024, etag }]`, em ordem crescente, com os `etag` iguais aos devolvidos pelo storage

### 4. Concluir upload

**Setup:** igual ao grupo 3. A inicia um upload de `16778240` bytes (`part_count: 2`). Para resolver a fila, usar `app.get(getQueueToken(VIDEO_PROCESSING_QUEUE))`.

#### 4.1. concluir-com-parte-faltando-retorna-409

**Covers AC:** #6
**Source:** auto
**Last sync:** 2026-12-17T23:47:16Z

**Steps:**
  1. Emite a URL e envia somente a parte 1 (16 MiB)
    - expect: o storage responde `200`
  2. POST /videos/:publicId/upload/complete com token de A
    - expect: status `409`, `error: "UPLOAD_INCOMPLETE"`
  3. Consulta o vídeo
    - expect: `status = 'draft'` e `upload_id` inalterado
    - expect: `queue.getJob('process-{id}')` retorna `undefined`

#### 4.2. concluir-com-todas-as-partes-enfileira-processamento

**Covers AC:** #7
**Source:** auto
**Last sync:** 2026-12-17T23:47:16Z

**Steps:**
  1. Emite as URLs e envia as partes 1 (16 MiB) e 2 (1 KiB)
    - expect: o storage responde `200` para as duas
  2. POST /videos/:publicId/upload/complete com token de A
    - expect: status `202`, body `{ public_id, status: "processing" }`
  3. Consulta o vídeo e a fila
    - expect: `upload_id` é `NULL`
    - expect: `status` ∈ {`processing`, `failed`}. O `video-worker` real consome a fila com o prefixo `bull`, e o conteúdo enviado não é vídeo, então o processamento pode já ter terminado em `failed`. A suíte não depende de o worker estar rodando.
    - expect: `queue.getJob('process-{id}')` existe, com `name = 'process-video'`, `data = { videoId: id }`, `opts.attempts = 3` e `opts.backoff = { type: 'exponential', delay: 30000 }`
    - expect: o objeto `videos/{id}/original` existe no bucket com `ContentLength = 16778240`

#### 4.3. concluir-duas-vezes-retorna-409-sem-novo-job

**Covers AC:** #8
**Source:** auto
**Last sync:** 2026-12-17T23:47:16Z

**Steps:**
  1. Conclui o upload como em 4.2
    - expect: `202`
  2. Guarda o `timestamp` do job `process-{id}`; faz um segundo POST /videos/:publicId/upload/complete com token de A
    - expect: status `409`, `error: "INVALID_VIDEO_STATUS"`
    - expect: o job `process-{id}` mantém o mesmo `timestamp`
    - expect: na fila não há outro job com `data.videoId = id`

### 5. Abortar upload

**Setup:** igual ao grupo 3. A inicia um upload de `16778240` bytes e envia a parte 1.

#### 5.1. abortar-remove-rascunho-e-multipart

**Covers AC:** #9
**Source:** auto
**Last sync:** 2026-12-17T23:47:16Z

**Steps:**
  1. Guarda `id` e `upload_id`; DELETE /videos/:publicId/upload com token de A
    - expect: status `204`, corpo vazio
  2. Consulta `videos` por `public_id`
    - expect: nenhuma linha
  3. `ListMultipartUploads` no bucket com prefixo `videos/{id}/`
    - expect: o `upload_id` guardado não aparece
  4. GET /videos/:publicId/upload/parts com token de A
    - expect: status `404`, `error: "VIDEO_NOT_FOUND"`
