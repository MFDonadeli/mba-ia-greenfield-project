---
kind: phase
name: phase-03-videos
status: dirty
issue_count: 0
sources_mtime:
  docs/phases/phase-03-videos/context.md: "2026-12-17T17:28:42-05:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-17T17:22:42-05:00"
issues:
  - id: AMB-1
    status: resolved
    summary: "Who may get playback/download URLs in Phase 03 (all videos are drafts)"
    resolved_by: phase-03-videos/TD-10
  - id: AMB-2
    status: resolved
    summary: "Is the next-frontend upload flow (BFF handlers + part loop) in Phase 03?"
    resolved_by: phase-03-videos/TD-02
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

_None._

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
- **AMB-1** _(resolved_by phase-03-videos/TD-10)_ — Who may get playback/download URLs in Phase 03 (all videos are drafts). Clarified: owner only — inherited global JWT guard (`phase-02-auth/TD-02`) + ownership check (video belongs to the user's channel); non-owner → domain error mapped to 404; no token → 401; only `status = ready`. Phases 04/05 widen access by visibility. Recorded as a `**Revisions:**` entry on TD-10 (same Option A).
- **AMB-2** _(resolved_by phase-03-videos/TD-02)_ — Is the next-frontend upload flow (BFF handlers + part loop) in Phase 03? Clarified: backend only (NestJS API + video worker + Compose services); "funcional" proven by e2e tests playing the client role against MinIO. TD-02's frontend side stays as the contract for the phase that builds the screens. Recorded as a `**Revisions:**` entry on TD-02 (same Option A).
