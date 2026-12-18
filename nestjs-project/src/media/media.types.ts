/** Subset of `ffprobe -print_format json -show_format -show_streams` used here. */
export interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  disposition?: { attached_pic?: number };
}

export interface FfprobeFormat {
  format_name?: string;
  duration?: string;
  tags?: Record<string, string>;
}

export interface FfprobeOutput {
  format: FfprobeFormat;
  streams: FfprobeStream[];
}

export type ContainerFormat = 'mp4' | 'webm';

export interface MediaMetadata {
  duration_seconds: number | null;
  width: number;
  height: number;
  container_format: ContainerFormat;
  video_codec: string;
  audio_codec: string | null;
}

/** Rejections decided from the probe (Error Catalog → worker failure reasons). */
export type MediaRejectionReason =
  | 'UNSUPPORTED_CONTAINER'
  | 'UNSUPPORTED_VIDEO_CODEC'
  | 'UNSUPPORTED_AUDIO_CODEC'
  | 'NO_VIDEO_STREAM';

export type MediaEvaluation =
  | { ok: true; metadata: MediaMetadata }
  | { ok: false; failure_reason: MediaRejectionReason };
