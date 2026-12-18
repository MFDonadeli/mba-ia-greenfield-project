import { evaluateMedia, thumbnailTimeSeconds } from './media-allowlist';
import type { FfprobeOutput, FfprobeStream } from './media.types';

const MP4_FORMAT = 'mov,mp4,m4a,3gp,3g2,mj2';
const MATROSKA_FORMAT = 'matroska,webm';

const videoStream = (codec: string): FfprobeStream => ({
  codec_type: 'video',
  codec_name: codec,
  width: 320,
  height: 240,
});
const audioStream = (codec: string): FfprobeStream => ({
  codec_type: 'audio',
  codec_name: codec,
});

function mp4Probe(
  streams: FfprobeStream[],
  brand = 'isom',
  duration = '2.000000',
): FfprobeOutput {
  return {
    format: {
      format_name: MP4_FORMAT,
      duration,
      tags: { major_brand: brand },
    },
    streams,
  };
}

function matroskaProbe(
  streams: FfprobeStream[],
  tags: Record<string, string> = {},
): FfprobeOutput {
  return {
    format: { format_name: MATROSKA_FORMAT, duration: '2.008000', tags },
    streams,
  };
}

const H264_AAC = [videoStream('h264'), audioStream('aac')];
const VP9_OPUS = [videoStream('vp9'), audioStream('opus')];

describe('evaluateMedia', () => {
  describe('container', () => {
    it.each([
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
      'M4V ',
    ])('should accept an MP4 with major_brand "%s"', (brand) => {
      const result = evaluateMedia(mp4Probe(H264_AAC, brand));

      expect(result).toEqual({
        ok: true,
        metadata: {
          duration_seconds: 2,
          width: 320,
          height: 240,
          container_format: 'mp4',
          video_codec: 'h264',
          audio_codec: 'aac',
        },
      });
    });

    it.each(['qt  ', '3gp4', 'M4A ', 'f4v '])(
      'should reject the "%s" brand with UNSUPPORTED_CONTAINER',
      (brand) => {
        expect(evaluateMedia(mp4Probe(H264_AAC, brand))).toEqual({
          ok: false,
          failure_reason: 'UNSUPPORTED_CONTAINER',
        });
      },
    );

    it('should reject an MP4-family file without a major_brand', () => {
      const probe = mp4Probe(H264_AAC);
      probe.format.tags = {};

      expect(evaluateMedia(probe)).toMatchObject({
        failure_reason: 'UNSUPPORTED_CONTAINER',
      });
    });

    it('should accept a WebM identified by doctype', () => {
      const result = evaluateMedia(
        matroskaProbe(VP9_OPUS, { doctype: 'webm' }),
      );

      expect(result).toMatchObject({
        ok: true,
        metadata: {
          container_format: 'webm',
          video_codec: 'vp9',
          audio_codec: 'opus',
        },
      });
    });

    it('should reject a doctype other than webm, whatever the codecs', () => {
      expect(
        evaluateMedia(matroskaProbe(VP9_OPUS, { doctype: 'matroska' })),
      ).toMatchObject({ failure_reason: 'UNSUPPORTED_CONTAINER' });
    });

    it.each([
      ['vp8', 'vorbis'],
      ['vp9', 'opus'],
      ['av1', 'opus'],
    ])(
      'should accept matroska,webm without doctype when the codecs are WebM-only (%s/%s)',
      (video, audio) => {
        const result = evaluateMedia(
          matroskaProbe([videoStream(video), audioStream(audio)]),
        );

        expect(result).toMatchObject({
          ok: true,
          metadata: { container_format: 'webm' },
        });
      },
    );

    it.each([
      ['h264', 'aac'],
      ['vp9', 'aac'],
    ])(
      'should reject matroska,webm without doctype carrying non-WebM codecs (%s/%s)',
      (video, audio) => {
        expect(
          evaluateMedia(
            matroskaProbe([videoStream(video), audioStream(audio)]),
          ),
        ).toMatchObject({ failure_reason: 'UNSUPPORTED_CONTAINER' });
      },
    );

    it.each(['avi', 'flv', 'mpegts', 'mp3'])(
      'should reject the "%s" format with UNSUPPORTED_CONTAINER',
      (formatName) => {
        const probe: FfprobeOutput = {
          format: { format_name: formatName, duration: '2' },
          streams: H264_AAC,
        };

        expect(evaluateMedia(probe)).toMatchObject({
          failure_reason: 'UNSUPPORTED_CONTAINER',
        });
      },
    );
  });

  describe('streams and codecs', () => {
    it('should reject an MP4 with no video stream with NO_VIDEO_STREAM', () => {
      expect(evaluateMedia(mp4Probe([audioStream('aac')]))).toEqual({
        ok: false,
        failure_reason: 'NO_VIDEO_STREAM',
      });
    });

    it('should not count cover art (attached_pic) as the video stream', () => {
      const coverArt: FfprobeStream = {
        ...videoStream('mjpeg'),
        disposition: { attached_pic: 1 },
      };

      expect(
        evaluateMedia(mp4Probe([coverArt, audioStream('aac')])),
      ).toMatchObject({ failure_reason: 'NO_VIDEO_STREAM' });
    });

    it.each(['hevc', 'mpeg4', 'mjpeg', 'prores'])(
      'should reject the %s video codec with UNSUPPORTED_VIDEO_CODEC',
      (codec) => {
        expect(
          evaluateMedia(mp4Probe([videoStream(codec), audioStream('aac')])),
        ).toEqual({ ok: false, failure_reason: 'UNSUPPORTED_VIDEO_CODEC' });
      },
    );

    it.each(['ac3', 'eac3', 'flac', 'pcm_s16le'])(
      'should reject the %s audio codec with UNSUPPORTED_AUDIO_CODEC',
      (codec) => {
        expect(
          evaluateMedia(mp4Probe([videoStream('h264'), audioStream(codec)])),
        ).toEqual({ ok: false, failure_reason: 'UNSUPPORTED_AUDIO_CODEC' });
      },
    );

    it('should reject when any audio stream, not only the first, is outside the list', () => {
      const streams = [
        videoStream('h264'),
        audioStream('aac'),
        audioStream('ac3'),
      ];

      expect(evaluateMedia(mp4Probe(streams))).toMatchObject({
        failure_reason: 'UNSUPPORTED_AUDIO_CODEC',
      });
    });

    it.each(['h264', 'vp8', 'vp9', 'av1'])(
      'should accept the %s video codec',
      (codec) => {
        expect(
          evaluateMedia(mp4Probe([videoStream(codec), audioStream('aac')])),
        ).toMatchObject({ ok: true, metadata: { video_codec: codec } });
      },
    );

    it.each(['aac', 'mp3', 'opus', 'vorbis'])(
      'should accept the %s audio codec',
      (codec) => {
        expect(
          evaluateMedia(mp4Probe([videoStream('h264'), audioStream(codec)])),
        ).toMatchObject({ ok: true, metadata: { audio_codec: codec } });
      },
    );

    it('should accept a video with no audio and report audio_codec null', () => {
      expect(evaluateMedia(mp4Probe([videoStream('h264')]))).toMatchObject({
        ok: true,
        metadata: { audio_codec: null },
      });
    });

    it('should report duration_seconds null when ffprobe gives no duration', () => {
      const probe = mp4Probe(H264_AAC);
      delete probe.format.duration;

      expect(evaluateMedia(probe)).toMatchObject({
        ok: true,
        metadata: { duration_seconds: null },
      });
    });
  });
});

describe('thumbnailTimeSeconds', () => {
  it.each([
    [10, 1],
    [2, 1],
    [1, 0.5],
    [0.4, 0.2],
    [0, 0],
    [null, 0],
  ])('should pick min(1, %p / 2) = %p', (duration, expected) => {
    expect(thumbnailTimeSeconds(duration)).toBe(expected);
  });
});
