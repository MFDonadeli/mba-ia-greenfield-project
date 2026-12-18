export const FFPROBE_BIN = 'ffprobe';
export const FFMPEG_BIN = 'ffmpeg';

/** Bounded so a slow or stalled input cannot block the worker (TD-08). */
export const PROBE_TIMEOUT_MS = 30_000;
export const THUMBNAIL_TIMEOUT_MS = 60_000;
export const PROBE_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
export const THUMBNAIL_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
export const THUMBNAIL_MAX_WIDTH = 640;
