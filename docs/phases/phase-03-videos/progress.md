# phase-03-videos — Progress

**Status:** in_progress
**SIs:** 1/11 completed

### SI-03.1 — Infra: subir valkey, minio e ffmpeg no ambiente Docker
- **Status:** completed
- **Tests:** no tests (Infra) — 5/5 acceptance criteria verified manually
- **Observations:**
  - Pinned `valkey/valkey:9.2.2` and `cgr.dev/chainguard/minio:latest-dev@sha256:57d8e2d5…` (MinIO RELEASE.2026-12-14T00-10-59Z, observed 2026-12-17). The image has no `curl`, so the MinIO healthcheck uses `wget -q --spider`.
  - Out of scope: the `db` service has no named volume (only the image's anonymous volume), so `docker compose down` + `up` (required by AC #5) starts Postgres with an empty database. Migrations were re-applied; the previous anonymous volume was left untouched on disk. Suggest a separate task to add a named volume for `db`.

### SI-03.2 — Configurar namespaces de storage e fila e registrar o módulo de fila
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-03.3 — Implementar StorageModule com clientes S3 interno e público
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-03.4 — Criar entidade Video, migração e gerador de public_id
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-03.5 — Expor endpoints de upload multipart (initiate, part-urls, parts, complete, abort)
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-03.6 — Implementar sonda de mídia, allowlist de formatos e extração de thumbnail
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-03.7 — Implementar o video-worker e o processamento do job process-video
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-03.8 — Implementar a varredura de uploads abandonados e reenfileiramento
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-03.9 — Expor leitura do vídeo e URLs de reprodução e download
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-03.10 — Verificar o fluxo ponta a ponta com o video-worker real
- **Status:** pending
- **Tests:** pending
- **Observations:** none

### SI-03.11 — Atualizar CLAUDE.md (raiz e nestjs-project) com a seção de vídeos
- **Status:** pending
- **Tests:** pending
- **Observations:** none
