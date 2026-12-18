import type { MediaRejectionReason } from '../media/media.types';

/** `videos.failure_reason` values written by the worker (Error Catalog). */
export type VideoFailureReason =
  | MediaRejectionReason
  | 'UNREADABLE_MEDIA'
  | 'PROCESSING_FAILED';

export const PROCESSING_FAILED: VideoFailureReason = 'PROCESSING_FAILED';
export const UNREADABLE_MEDIA: VideoFailureReason = 'UNREADABLE_MEDIA';

/** Lifetime of the internal GET URL read by ffprobe and ffmpeg in one job. */
export const INTERNAL_READ_URL_TTL_SECONDS = 15 * 60;

export const THUMBNAIL_CONTENT_TYPE = 'image/jpeg';
