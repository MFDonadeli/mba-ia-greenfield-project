import { randomBytes } from 'node:crypto';

/**
 * Public video id: 64 random bits, base64url → 11 chars in `[A-Za-z0-9_-]`
 * (phase-03-videos/TD-09). Collisions are handled by the caller's retry on
 * unique violation.
 */
export const generatePublicId = (): string =>
  randomBytes(8).toString('base64url');
