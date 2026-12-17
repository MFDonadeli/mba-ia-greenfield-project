---
kind: phase
name: phase-03-videos
status: dirty
issue_count: 2
sources_mtime:
  docs/phases/phase-03-videos/context.md: "2026-12-17T17:28:42-05:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-17T17:22:42-05:00"
issues:
  - id: AMB-1
    status: open
    summary: "Who may get playback/download URLs in Phase 03 (all videos are drafts)"
  - id: AMB-2
    status: open
    summary: "Is the next-frontend upload flow (BFF handlers + part loop) in Phase 03?"
  - id: MD-1
    status: resolved
    summary: "No TD on accepted upload formats / non-browser-playable codecs"
    resolved_by: phase-03-videos/TD-13
  - id: MD-2
    status: resolved
    summary: "No TD names the S3 client library; all TD Libraries fields are empty"
    resolved_by: phase-03-videos/TD-14
advisories: []
---

# phase-03-videos — Validation

## Findings

### Inconsistencies

_None._

### Ambiguities

- **AMB-1** — Access policy for the playback/download URLs is undefined for this phase. `phase-03-videos/TD-10` says "Who may request a URL (owner vs public vs unlisted) is governed by the visibility rules of Phases 04/05. This phase defines the mechanism and limits issuance to videos whose processing is `ready`." Phase 03 has no publication field (TD-11 Note: publication is a separate Phase 04 field), so every `ready` video is still unpublished. The capabilities "Reprodução via streaming (sem necessidade de download completo)" and "Download do vídeo pelo usuário" cannot be turned into endpoints without knowing who may call them: (a) owner only (authenticated, ownership check) until Phase 04 adds visibility; (b) any authenticated user; (c) anyone holding the `publicId` (anonymous). Option (c) would expose unpublished videos before Phase 04's visibility rules exist. Explicit choice: pick the Phase 03 access rule for the playback/download endpoints (and whether the guard is the inherited custom JWT guard, `phase-02-auth/TD-02` Note).

- **AMB-2** — Subproject boundary for the upload flow is unclear. `## Scope` names no affected subproject, the UI inventory is deferred, and the deliverable says "upload de até 10GB funcional". Meanwhile `phase-03-videos/TD-02` describes a "Frontend side: a part-upload loop ... talking to storage directly, while initiate/sign/list/complete/abort go through BFF Route Handlers", and TD-04 defines a browser-facing `S3_PUBLIC_ENDPOINT`. An implementer must ask whether Phase 03 delivers: (a) backend only — NestJS endpoints + worker + Compose services, with "funcional" proven by e2e tests that play the client role against MinIO; (b) backend plus the `next-frontend/` BFF Route Handlers (initiate/sign/list/complete/abort, playback/download URL) without screens; or (c) backend plus BFF plus the client-side part-upload loop. Explicit choice: state which subprojects and layers Phase 03 delivers, so `/plan-build` knows whether `next-frontend/` SIs exist.

### Missing Decisions

_None._

### Dependency Gaps

_None._

### Inherited Constraint Conflicts

_None._

### Unresolved Open Questions

_None._

### UI Coverage Gaps

_None._ _(UI Inventory is deferred — Check 7 not applicable.)_

## Resolved Issues

- **MD-1** _(resolved_by phase-03-videos/TD-13)_ — No TD on accepted upload formats / non-browser-playable codecs. Closed by TD-13 B (worker-side `ffprobe` allowlist + coarse `video/*` check at initiate), added via `/research` and recorded in the decisions doc.
- **MD-2** _(resolved_by phase-03-videos/TD-14)_ — No TD names the S3 client library; all TD Libraries fields were empty. Closed by TD-14 A (AWS SDK v3) and the `**Libraries:**` lines now on TD-01, TD-02, TD-04, TD-10 and TD-14.
