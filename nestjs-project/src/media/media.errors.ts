/** ffprobe exited non-zero or printed no `format` → `UNREADABLE_MEDIA` (TD-11). */
export class UnreadableMediaError extends Error {
  readonly failureReason = 'UNREADABLE_MEDIA';

  constructor(detail: string) {
    super(`Unreadable media: ${detail}`);
    this.name = this.constructor.name;
  }
}

/** ffprobe/ffmpeg killed by the timeout: transient, retried by the job (TD-11). */
export class MediaToolTimeoutError extends Error {
  constructor(tool: string, timeoutMs: number) {
    super(`${tool} timed out after ${timeoutMs} ms`);
    this.name = this.constructor.name;
  }
}

/** ffmpeg did not produce a JPEG frame. */
export class ThumbnailExtractionError extends Error {
  constructor(detail: string) {
    super(`Thumbnail extraction failed: ${detail}`);
    this.name = this.constructor.name;
  }
}
