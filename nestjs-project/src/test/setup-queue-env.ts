// Jest setupFile for `npm test` (unit + integration) only — NOT for e2e.
// Puts every queue created by these suites under a reserved key prefix, so the
// `video-worker` from Compose (default prefix `bull`) never consumes test jobs
// and compiled test modules never become a second consumer of the real queue
// (per phase-03-videos/TD-12 Note).
process.env.QUEUE_PREFIX = 'bull-test';
