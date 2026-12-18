import { execFile, type ExecFileException } from 'node:child_process';
import { Injectable } from '@nestjs/common';
import {
  FFMPEG_BIN,
  FFPROBE_BIN,
  PROBE_MAX_BUFFER_BYTES,
  PROBE_TIMEOUT_MS,
  THUMBNAIL_MAX_BUFFER_BYTES,
  THUMBNAIL_MAX_WIDTH,
  THUMBNAIL_TIMEOUT_MS,
} from './media.constants';
import {
  MediaToolTimeoutError,
  ThumbnailExtractionError,
  UnreadableMediaError,
} from './media.errors';
import type { FfprobeOutput } from './media.types';

const JPEG_SOI = [0xff, 0xd8];
const MAX_BUFFER_ERROR_CODE = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
const REDACTED_INPUT = '<input>';

/**
 * ffprobe/ffmpeg echo the input in stderr. The input is a presigned URL (a
 * bearer credential), so it must not reach error messages, logs or the job's
 * `failedReason` stored in the queue.
 */
const redact = (stderr: Buffer, inputUrl: string): string =>
  stderr.toString().split(inputUrl).join(REDACTED_INPUT).trim();

interface RunOptions {
  timeoutMs: number;
  maxBuffer: number;
}

interface RunResult {
  error: ExecFileException | null;
  stdout: Buffer;
  stderr: Buffer;
}

/**
 * Runs the ffprobe/ffmpeg binaries with `execFile` (no shell), reading the
 * input over an internal presigned URL (phase-03-videos/TD-08).
 */
@Injectable()
export class MediaProbeService {
  async probe(
    inputUrl: string,
    timeoutMs = PROBE_TIMEOUT_MS,
  ): Promise<FfprobeOutput> {
    const { error, stdout, stderr } = await this.run(
      FFPROBE_BIN,
      [
        '-v',
        'error',
        '-print_format',
        'json',
        '-show_format',
        '-show_streams',
        inputUrl,
      ],
      { timeoutMs, maxBuffer: PROBE_MAX_BUFFER_BYTES },
    );
    if (error) {
      throw new UnreadableMediaError(
        `ffprobe exited with ${error.code ?? 'error'}: ${redact(stderr, inputUrl)}`,
      );
    }

    let parsed: Partial<FfprobeOutput>;
    try {
      parsed = JSON.parse(stdout.toString()) as Partial<FfprobeOutput>;
    } catch {
      throw new UnreadableMediaError('ffprobe output is not JSON');
    }
    if (!parsed.format) {
      throw new UnreadableMediaError(
        redact(stderr, inputUrl) || 'ffprobe output has no format',
      );
    }
    return { format: parsed.format, streams: parsed.streams ?? [] };
  }

  async extractThumbnail(
    inputUrl: string,
    atSeconds: number,
    timeoutMs = THUMBNAIL_TIMEOUT_MS,
  ): Promise<Buffer> {
    const { error, stdout, stderr } = await this.run(
      FFMPEG_BIN,
      [
        '-v',
        'error',
        '-ss',
        String(atSeconds),
        '-i',
        inputUrl,
        '-frames:v',
        '1',
        '-vf',
        `scale='min(${THUMBNAIL_MAX_WIDTH},iw)':-2`,
        '-f',
        'image2',
        '-c:v',
        'mjpeg',
        'pipe:1',
      ],
      { timeoutMs, maxBuffer: THUMBNAIL_MAX_BUFFER_BYTES },
    );
    if (error) {
      throw new ThumbnailExtractionError(
        `ffmpeg exited with ${error.code ?? 'error'}: ${redact(stderr, inputUrl)}`,
      );
    }
    if (
      stdout.length < 2 ||
      stdout[0] !== JPEG_SOI[0] ||
      stdout[1] !== JPEG_SOI[1]
    ) {
      throw new ThumbnailExtractionError('ffmpeg produced no JPEG frame');
    }
    return stdout;
  }

  /** Resolves with the exit error instead of rejecting; a timeout rejects. */
  private run(
    bin: string,
    args: string[],
    { timeoutMs, maxBuffer }: RunOptions,
  ): Promise<RunResult> {
    return new Promise((resolve, reject) => {
      execFile(
        bin,
        args,
        {
          encoding: 'buffer',
          timeout: timeoutMs,
          killSignal: 'SIGKILL',
          maxBuffer,
        },
        (error, stdout, stderr) => {
          // `killed` is also set when maxBuffer is exceeded; that is not a timeout.
          if (error?.killed && error.code !== MAX_BUFFER_ERROR_CODE) {
            reject(new MediaToolTimeoutError(bin, timeoutMs));
            return;
          }
          resolve({ error, stdout, stderr });
        },
      );
    });
  }
}
