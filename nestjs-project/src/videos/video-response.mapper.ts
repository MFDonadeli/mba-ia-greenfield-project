import type { VideoResponseDto } from './dto/video-response.dto';
import type { Video } from './entities/video.entity';

/** `Video` → snake_case owner view; the caller signs the thumbnail URL. */
export function toVideoResponse(
  video: Video,
  thumbnailUrl: string | null,
): VideoResponseDto {
  return {
    public_id: video.public_id,
    title: video.title,
    original_filename: video.original_filename,
    mime_type: video.mime_type,
    size_bytes: Number(video.size_bytes),
    status: video.status,
    duration_seconds:
      video.duration_seconds === null ? null : Number(video.duration_seconds),
    width: video.width,
    height: video.height,
    container_format: video.container_format,
    video_codec: video.video_codec,
    audio_codec: video.audio_codec,
    failure_reason: video.failure_reason,
    thumbnail_url: thumbnailUrl,
    created_at: video.created_at.toISOString(),
    updated_at: video.updated_at.toISOString(),
  };
}
