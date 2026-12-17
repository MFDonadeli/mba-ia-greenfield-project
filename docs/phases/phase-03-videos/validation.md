---
kind: phase
name: phase-03-videos
status: dirty
issue_count: 4
sources_mtime:
  docs/phases/phase-03-videos/context.md: "2026-12-17T17:01:36-05:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-17T10:05:22-05:00"
issues:
  - id: AMB-1
    status: open
    summary: "Who may get playback/download URLs in Phase 03 (all videos are drafts)"
  - id: AMB-2
    status: open
    summary: "Is the next-frontend upload flow (BFF handlers + part loop) in Phase 03?"
  - id: MD-1
    status: open
    summary: "No TD on accepted upload formats / non-browser-playable codecs"
  - id: MD-2
    status: open
    summary: "No TD names the S3 client library; all TD Libraries fields are empty"
advisories: []
---

# phase-03-videos — Validation

## Findings

### Inconsistencies

_None._

### Ambiguities

- **AMB-1** — Access policy for the playback/download URLs is undefined for this phase. `phase-03-videos/TD-10` says "Who may request a URL (owner vs public vs unlisted) is governed by the visibility rules of Phases 04/05. This phase defines the mechanism and limits issuance to videos whose processing is `ready`." In Phase 03 every video stays `draft`-origin with no publication field (TD-11 Note: publication is a Phase 04 field), so the capabilities "Reprodução via streaming (sem necessidade de download completo)" and "Download do vídeo pelo usuário" cannot be turned into endpoints without knowing who may call them: (a) owner only (authenticated, `ownerId` check) until Phase 04 adds visibility; (b) any authenticated user; (c) anyone holding the `publicId` (anonymous). Option (c) would expose unpublished drafts before Phase 04's visibility rules exist. Explicit choice: pick the Phase 03 access rule for the playback/download endpoints (and whether the guard is the inherited custom JWT guard from `phase-02-auth/TD-02`).

- **AMB-2** — Subproject boundary for the upload flow is unclear. `## Scope` names no affected subproject, the UI inventory is deferred, and the deliverable says "upload de até 10GB funcional". Meanwhile `phase-03-videos/TD-02` describes a "Frontend side: a part-upload loop ... talking to storage directly, while initiate/sign/list/complete/abort go through BFF Route Handlers", and TD-04 defines a browser-facing `S3_PUBLIC_ENDPOINT`. An implementer must ask whether Phase 03 delivers: (a) backend only — NestJS endpoints + worker + Compose services, with "funcional" proven by e2e tests that play the client role against MinIO; or (b) backend plus the `next-frontend/` BFF Route Handlers (initiate/sign/list/complete/abort, playback/download URL) without screens; or (c) backend plus BFF plus the client-side part-upload loop. Explicit choice: state which subprojects and layers Phase 03 delivers, so `/plan-build` knows whether `next-frontend/` SIs exist.

### Missing Decisions

- **MD-1** — "Upload de vídeos com suporte a arquivos de até 10GB" and "Reprodução via streaming (sem necessidade de download completo)" require a choice on which inputs are accepted, and no TD makes it. TD-10 states Range playback works "for browser-playable files" and that HLS/transcoding is not adopted; TD-11 only fails inputs FFmpeg "can't parse or with no video stream". A parseable but non-browser-playable upload (e.g., HEVC, MKV/AVI container, non-faststart MP4) would reach `ready` yet not stream in the browser. Undecided: (a) declared content-type/extension allowlist at initiate; (b) worker-side codec/container check after `ffprobe` that marks such videos `failed`; (c) accept anything and document the playback limitation; (d) a lightweight remux (e.g., `-c copy -movflags +faststart`) for compatible codecs. Explicit choice: run `/research phase-03-videos` (or `/plan-resolve`) to add a TD for the accepted-input policy.

- **MD-2** — No current-scope TD names the S3 client library, and every TD in `## Decisions Index` / `## Decisions Detail` has `**Libraries:** —`. The decided designs depend on concrete libraries: TD-01 (BullMQ on Valkey → `bullmq`, `@nestjs/bullmq`, named only in TD-01's prose), TD-02/TD-04/TD-10 (multipart, `ListParts`, `AbortMultipartUpload`, two S3 clients and presigned `UploadPart`/`GetObject` with header overrides → an S3 SDK and presigner, which no TD names). Without a decided S3 SDK and filled `**Libraries:**` fields, `/plan-resolve` cannot build `library-refs.md` and `/plan-build` has no pinned library for these SIs. Explicit choice: decide the S3 client library (e.g., AWS SDK for JavaScript v3 `@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner`, or the MinIO JS client) and fill the `**Libraries:**` field of TD-01, TD-02, TD-04 and TD-10 (via `/plan-resolve`, which appends a revision to the existing TDs).

### Dependency Gaps

_None._

### Inherited Constraint Conflicts

_None._

### Unresolved Open Questions

_None._

### UI Coverage Gaps

_None._ _(UI Inventory is deferred — Check 7 not applicable.)_

## Resolved Issues

_No issues resolved yet._
