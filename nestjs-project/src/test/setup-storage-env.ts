// Jest setupFile (unit, integration and e2e). Tests run inside the nestjs-api
// container, where the browser-facing `S3_PUBLIC_ENDPOINT` (localhost:9000) is
// unreachable. Signing URLs with the internal endpoint lets tests `fetch` them
// (per phase-03-videos/TD-04 — "Tests: http://minio:9000").
process.env.S3_PUBLIC_ENDPOINT = process.env.S3_ENDPOINT;
