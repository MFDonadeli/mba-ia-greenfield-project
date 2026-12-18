export const PUBLIC_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;
export const MAX_PUBLIC_ID_ATTEMPTS = 5;
export const MAX_PART_COUNT = 10000;
export const TITLE_MAX_LENGTH = 100;

export const PROCESS_VIDEO_JOB_OPTIONS = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 30000 },
} as const;

export const processVideoJobId = (videoId: string): string =>
  `process-${videoId}`;

export const originalStorageKey = (videoId: string): string =>
  `videos/${videoId}/original`;

export const thumbnailStorageKey = (videoId: string): string =>
  `videos/${videoId}/thumbnail.jpg`;
