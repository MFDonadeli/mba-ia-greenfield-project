import type {
  ContainerFormat,
  FfprobeOutput,
  FfprobeStream,
  MediaEvaluation,
} from './media.types';

/**
 * Inputs that play in a browser (phase-03-videos/TD-13 Decision + Note).
 * ffprobe groups mp4/mov and matroska/webm under one `format_name`, so MP4 is
 * told apart by its ISO-BMFF `major_brand` and WebM by `doctype`, falling back
 * to WebM-only codecs when ffprobe does not expose `doctype`.
 */
export const MEDIA_ALLOWLIST = {
  mp4: {
    formatNameToken: 'mp4',
    majorBrands: [
      'isom',
      'iso2',
      'iso3',
      'iso4',
      'iso5',
      'iso6',
      'mp41',
      'mp42',
      'avc1',
      'dash',
      'M4V',
    ],
  },
  webm: {
    formatNameToken: 'webm',
    doctype: 'webm',
    videoCodecs: ['vp8', 'vp9', 'av1'],
    audioCodecs: ['opus', 'vorbis'],
  },
  videoCodecs: ['h264', 'vp8', 'vp9', 'av1'],
  audioCodecs: ['aac', 'mp3', 'opus', 'vorbis'],
} as const satisfies {
  mp4: { formatNameToken: string; majorBrands: readonly string[] };
  webm: {
    formatNameToken: string;
    doctype: string;
    videoCodecs: readonly string[];
    audioCodecs: readonly string[];
  };
  videoCodecs: readonly string[];
  audioCodecs: readonly string[];
};

const includes = (list: readonly string[], value: string | undefined) =>
  value !== undefined && list.includes(value);

/** ffprobe pads four-character brands with spaces (`qt  `, `M4V `). */
const tag = (tags: Record<string, string> | undefined, key: string) =>
  tags?.[key]?.trimEnd();

function detectContainer(
  probe: FfprobeOutput,
  video: FfprobeStream | undefined,
  audio: FfprobeStream[],
): ContainerFormat | null {
  const formatNames = (probe.format.format_name ?? '').split(',');
  const { mp4, webm } = MEDIA_ALLOWLIST;

  if (formatNames.includes(mp4.formatNameToken)) {
    const brand = tag(probe.format.tags, 'major_brand');
    return includes(mp4.majorBrands, brand) ? 'mp4' : null;
  }

  if (formatNames.includes(webm.formatNameToken)) {
    const doctype = tag(probe.format.tags, 'doctype');
    if (doctype !== undefined) {
      return doctype === webm.doctype ? 'webm' : null;
    }
    const webmOnlyCodecs =
      video !== undefined &&
      includes(webm.videoCodecs, video.codec_name) &&
      audio.every((s) => includes(webm.audioCodecs, s.codec_name));
    return webmOnlyCodecs ? 'webm' : null;
  }

  return null;
}

export function evaluateMedia(probe: FfprobeOutput): MediaEvaluation {
  // Cover art is exposed as a video stream; it is not the video.
  const video = probe.streams.find(
    (s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1,
  );
  const audio = probe.streams.filter((s) => s.codec_type === 'audio');

  const container = detectContainer(probe, video, audio);
  if (container === null) {
    return { ok: false, failure_reason: 'UNSUPPORTED_CONTAINER' };
  }
  if (video === undefined) {
    return { ok: false, failure_reason: 'NO_VIDEO_STREAM' };
  }
  if (!includes(MEDIA_ALLOWLIST.videoCodecs, video.codec_name)) {
    return { ok: false, failure_reason: 'UNSUPPORTED_VIDEO_CODEC' };
  }
  if (
    !audio.every((s) => includes(MEDIA_ALLOWLIST.audioCodecs, s.codec_name))
  ) {
    return { ok: false, failure_reason: 'UNSUPPORTED_AUDIO_CODEC' };
  }

  const duration = Number.parseFloat(probe.format.duration ?? '');
  return {
    ok: true,
    metadata: {
      duration_seconds: Number.isFinite(duration) ? duration : null,
      width: video.width ?? 0,
      height: video.height ?? 0,
      container_format: container,
      video_codec: video.codec_name ?? '',
      audio_codec: audio[0]?.codec_name ?? null,
    },
  };
}

/** Frame time for the thumbnail: `min(1s, duration/2)` (phase-03-videos/TD-08). */
export function thumbnailTimeSeconds(durationSeconds: number | null): number {
  if (durationSeconds === null || durationSeconds <= 0) return 0;
  return Math.min(1, durationSeconds / 2);
}
