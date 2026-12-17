---
subproject: backend
runner: jest+supertest
scope: phase-03-videos
si: SI-03.9
target_file: test/videos-read.e2e-spec.ts
---

# Leitura de vídeo e URLs de reprodução/download — Test Plan

## Application Overview

Três rotas autenticadas e restritas ao dono expõem o estado de um vídeo e as URLs pré-assinadas para consumi-lo direto do storage, sem passar pela API:

- `GET /videos/:publicId` devolve o estado no ciclo `draft → processing → ready | failed`, os metadados e, quando o vídeo está `ready`, uma `thumbnail_url` assinada.
- `GET /videos/:publicId/playback-url` devolve uma URL de `GetObject` para streaming progressivo por HTTP Range (`206`).
- `GET /videos/:publicId/download-url` devolve a mesma primitiva, acrescida de `Content-Disposition: attachment` com o nome original (RFC 6266, `filename*=UTF-8''…`).

As URLs só são emitidas com `status = ready`; nos outros estados a resposta é `409 VIDEO_NOT_READY`. Quem não é dono recebe `404 VIDEO_NOT_FOUND`, idêntico ao de um id inexistente, e uma requisição sem token recebe `401`.

## Test Scenarios

### 1. Consultar o vídeo (GET /videos/:publicId)

**Setup:**
- Antes da suíte:
  - bootstrap de `AppModule` via `Test.createTestingModule(...).compile()`, reproduzindo pipes e filtros globais de `main.ts` como em `test/auth.e2e-spec.ts`;
  - `setupFiles` do e2e (`dotenv/config` + `src/test/setup-storage-env.ts`).
- Em `beforeEach`:
  - `cleanAllTables(dataSource)`;
  - cria dois usuários confirmados, A (dono) e B (não-dono), cada um com seu canal, e obtém os `access_token` via `POST /auth/login`;
  - semeia vídeos do canal de A direto pelo repositório `Video`, sem passar pelo worker e sem job na fila:
    - `vProcessing`: `status = processing`, `thumbnail_key = NULL`;
    - `vReady`: `status = ready`, `original_filename = 'Férias 2026.mp4'`, metadados de `test/fixtures/sample.mp4` (`duration_seconds ≈ 2`, `320×240`, `mp4`/`h264`/`aac`) e `thumbnail_key = 'videos/{id}/thumbnail.jpg'`. Os objetos `videos/{id}/original` (bytes de `test/fixtures/sample.mp4`, `video/mp4`) e `videos/{id}/thumbnail.jpg` (bytes JPEG, `image/jpeg`) são gravados via `StorageService.putObject`;
    - `vFailed`: `status = failed`, `failure_reason = 'UNREADABLE_MEDIA'`.
- Em `afterAll`: `app.close()`.

#### 1.1. consultar-video-nao-pronto-sem-thumbnail

**Covers AC:** #1
**Source:** auto
**Last sync:** 2026-12-17T23:47:16Z

**Steps:**
  1. GET /videos/{vProcessing.public_id} com token de A
    - expect: status `200`
    - expect: body com `public_id`, `title`, `original_filename`, `mime_type`, `size_bytes` (número), `status: "processing"`, `failure_reason: null`, `thumbnail_url: null`, `created_at` e `updated_at` em ISO-8601
    - expect: os campos de metadado (`duration_seconds`, `width`, `height`, `container_format`, `video_codec`, `audio_codec`) são `null`
  2. GET /videos/{vFailed.public_id} com token de A
    - expect: status `200`, `status: "failed"`, `failure_reason: "UNREADABLE_MEDIA"`, `thumbnail_url: null`

#### 1.2. consultar-video-pronto-com-thumbnail-assinada

**Covers AC:** #2
**Source:** auto
**Last sync:** 2026-12-17T23:47:16Z

**Steps:**
  1. GET /videos/{vReady.public_id} com token de A
    - expect: status `200`, `status: "ready"`, `width: 320`, `height: 240`, `container_format: "mp4"`, `video_codec: "h264"`, `audio_codec: "aac"`
    - expect: `thumbnail_url` é uma string que aponta para `S3_ENDPOINT` e contém `X-Amz-Signature`
  2. `fetch(thumbnail_url)`
    - expect: status `200`, header `Content-Type: image/jpeg`

### 2. URL de reprodução (GET /videos/:publicId/playback-url)

**Setup:** igual ao grupo 1.

#### 2.1. playback-url-permite-range-206

**Covers AC:** #3
**Source:** auto
**Last sync:** 2026-12-17T23:47:16Z

**Steps:**
  1. GET /videos/{vReady.public_id}/playback-url com token de A
    - expect: status `200`, body `{ url, expires_at }`
    - expect: `expires_at` em ISO-8601, cerca de `PLAYBACK_URL_TTL_SECONDS` no futuro (tolerância de alguns segundos)
  2. `fetch(url, { headers: { Range: 'bytes=0-1023' } })`
    - expect: status `206`
    - expect: header `Content-Range` começa com `bytes 0-1023/`
    - expect: corpo com exatamente 1024 bytes, iguais aos primeiros 1024 de `test/fixtures/sample.mp4`

#### 2.2. playback-url-de-video-nao-pronto-retorna-409

**Covers AC:** #5
**Source:** auto
**Last sync:** 2026-12-17T23:47:16Z

**Steps:**
  1. GET /videos/{vProcessing.public_id}/playback-url com token de A
    - expect: status `409`, `error: "VIDEO_NOT_READY"`
  2. GET /videos/{vFailed.public_id}/playback-url com token de A
    - expect: status `409`, `error: "VIDEO_NOT_READY"`

### 3. URL de download (GET /videos/:publicId/download-url)

**Setup:** igual ao grupo 1.

#### 3.1. download-url-traz-content-disposition-com-nome-original

**Covers AC:** #4
**Source:** auto
**Last sync:** 2026-12-17T23:47:16Z

**Steps:**
  1. GET /videos/{vReady.public_id}/download-url com token de A
    - expect: status `200`, body `{ url, expires_at }`
  2. `fetch(url)`
    - expect: status `200`
    - expect: header `Content-Disposition` começa com `attachment`
    - expect: o header contém `filename*=UTF-8''F%C3%A9rias%202026.mp4` e um `filename="…"` de fallback ASCII

#### 3.2. download-url-de-video-nao-pronto-retorna-409

**Covers AC:** #5
**Source:** auto
**Last sync:** 2026-12-17T23:47:16Z

**Steps:**
  1. GET /videos/{vProcessing.public_id}/download-url com token de A
    - expect: status `409`, `error: "VIDEO_NOT_READY"`

### 4. Autorização das rotas de leitura

**Setup:** igual ao grupo 1.

#### 4.1. leitura-por-nao-dono-ou-id-inexistente-retorna-404-identico

**Covers AC:** #6
**Source:** auto
**Last sync:** 2026-12-17T23:47:16Z

**Steps:**
  1. Com token de B, chama GET /videos/{vReady.public_id}, …/playback-url e …/download-url
    - expect: as três retornam `404` com `error: "VIDEO_NOT_FOUND"`
  2. Com token de A, chama as mesmas três rotas com `public_id` `AAAAAAAAAAA` (inexistente)
    - expect: `404` com `statusCode` e `error` iguais aos do passo 1, sem nenhum campo que diferencie "existe, mas é de outro" de "não existe"

#### 4.2. leitura-sem-token-retorna-401

**Covers AC:** #6
**Source:** auto
**Last sync:** 2026-12-17T23:47:16Z

**Steps:**
  1. Chama GET /videos/{vReady.public_id}, …/playback-url e …/download-url sem header `Authorization`
    - expect: as três retornam `401`
