import { ApiProperty } from '@nestjs/swagger';
import { VideoStatus } from '../entities/video.entity';

/** Owner view of a video (`GET /videos/:publicId`, phase-03-videos). */
export class VideoResponseDto {
  @ApiProperty({ example: 'dQw4w9WgXcQ' })
  public_id!: string;

  @ApiProperty({ example: 'Férias 2026' })
  title!: string;

  @ApiProperty({ example: 'Férias 2026.mp4' })
  original_filename!: string;

  @ApiProperty({ example: 'video/mp4' })
  mime_type!: string;

  @ApiProperty({ type: 'integer', example: 10485760 })
  size_bytes!: number;

  @ApiProperty({ enum: VideoStatus, enumName: 'VideoStatus' })
  status!: VideoStatus;

  @ApiProperty({ type: 'number', nullable: true, example: 2 })
  duration_seconds!: number | null;

  @ApiProperty({ type: 'integer', nullable: true, example: 1280 })
  width!: number | null;

  @ApiProperty({ type: 'integer', nullable: true, example: 720 })
  height!: number | null;

  @ApiProperty({ type: 'string', nullable: true, example: 'mp4' })
  container_format!: string | null;

  @ApiProperty({ type: 'string', nullable: true, example: 'h264' })
  video_codec!: string | null;

  @ApiProperty({ type: 'string', nullable: true, example: 'aac' })
  audio_codec!: string | null;

  @ApiProperty({
    type: 'string',
    nullable: true,
    example: null,
    description: 'Set when status is failed (e.g. UNREADABLE_MEDIA)',
  })
  failure_reason!: string | null;

  @ApiProperty({
    type: 'string',
    nullable: true,
    description:
      'Presigned thumbnail URL; present only when status is ready, otherwise null',
  })
  thumbnail_url!: string | null;

  @ApiProperty({ format: 'date-time' })
  created_at!: string;

  @ApiProperty({ format: 'date-time' })
  updated_at!: string;
}

/** A presigned storage URL and when it stops working. */
export class SignedVideoUrlDto {
  @ApiProperty({ description: 'Presigned GetObject URL' })
  url!: string;

  @ApiProperty({ format: 'date-time' })
  expires_at!: string;
}
