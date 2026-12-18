import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiResponse,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import type { JwtPayload } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { ApiErrorEnvelope } from '../common/openapi/api-error-envelope.dto';
import { InitiateUploadDto } from './dto/initiate-upload.dto';
import { PartUrlsDto } from './dto/part-urls.dto';
import { SignedVideoUrlDto, VideoResponseDto } from './dto/video-response.dto';
import { VideosService } from './videos.service';
import type {
  CompleteUploadResult,
  InitiateUploadResult,
  PartUrlsResult,
  UploadedPartsResult,
} from './videos.types';

const errorEnvelope = { $ref: getSchemaPath(ApiErrorEnvelope) };

const ApiUnauthorized = () =>
  ApiResponse({
    status: 401,
    description: 'Missing or invalid access token',
    schema: errorEnvelope,
  });

const ApiVideoNotFound = () =>
  ApiResponse({
    status: 404,
    description:
      'VIDEO_NOT_FOUND — unknown or malformed publicId, or not owned by the caller',
    schema: errorEnvelope,
  });

const ApiNotDraft = () =>
  ApiResponse({
    status: 409,
    description: 'INVALID_VIDEO_STATUS — video is not draft',
    schema: errorEnvelope,
  });

const ApiNotReady = () =>
  ApiResponse({
    status: 409,
    description: 'VIDEO_NOT_READY — URLs are issued only when status is ready',
    schema: errorEnvelope,
  });

const ApiPublicIdParam = () =>
  ApiParam({
    name: 'publicId',
    description: 'Public video id (11 chars, base64url)',
    example: 'dQw4w9WgXcQ',
  });

@ApiTags('videos')
@ApiBearerAuth('access-token')
@Controller('videos')
export class VideosController {
  constructor(private readonly videosService: VideosService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Start a multipart video upload',
    description:
      'Creates the video as a draft in the caller’s channel and opens an S3 multipart upload. The bytes go straight to storage through presigned part URLs.',
  })
  @ApiResponse({
    status: 201,
    description: 'Draft created',
    schema: {
      properties: {
        public_id: { type: 'string', example: 'dQw4w9WgXcQ' },
        status: { type: 'string', enum: ['draft'] },
        part_size_bytes: { type: 'integer', example: 16777216 },
        part_count: { type: 'integer', example: 2 },
        url_ttl_seconds: { type: 'integer', example: 3600 },
      },
    },
  })
  @ApiResponse({
    status: 400,
    description:
      'VALIDATION_ERROR, or UPLOAD_TOO_LARGE when size_bytes exceeds the limit',
    schema: errorEnvelope,
  })
  @ApiUnauthorized()
  @ApiResponse({
    status: 415,
    description:
      'UNSUPPORTED_MEDIA_TYPE — mime_type does not start with video/',
    schema: errorEnvelope,
  })
  async initiateUpload(
    @CurrentUser() user: JwtPayload,
    @Body() dto: InitiateUploadDto,
  ): Promise<InitiateUploadResult> {
    return this.videosService.initiateUpload(user.sub, dto);
  }

  @Post(':publicId/upload/part-urls')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Issue presigned part upload URLs',
    description:
      'Returns presigned UploadPart URLs for up to 100 part numbers, in the requested order.',
  })
  @ApiPublicIdParam()
  @ApiResponse({
    status: 200,
    description: 'Presigned URLs',
    schema: {
      properties: {
        urls: {
          type: 'array',
          items: {
            properties: {
              part_number: { type: 'integer' },
              url: { type: 'string', format: 'uri' },
            },
          },
        },
        expires_at: { type: 'string', format: 'date-time' },
      },
    },
  })
  @ApiResponse({
    status: 400,
    description:
      'VALIDATION_ERROR, or INVALID_PART_NUMBER when a part number exceeds part_count',
    schema: errorEnvelope,
  })
  @ApiUnauthorized()
  @ApiVideoNotFound()
  @ApiNotDraft()
  async signUploadParts(
    @CurrentUser() user: JwtPayload,
    @Param('publicId') publicId: string,
    @Body() dto: PartUrlsDto,
  ): Promise<PartUrlsResult> {
    return this.videosService.signUploadParts(
      user.sub,
      publicId,
      dto.part_numbers,
    );
  }

  @Get(':publicId/upload/parts')
  @ApiOperation({
    summary: 'List uploaded parts',
    description: 'Lists the parts already stored, for resuming an upload.',
  })
  @ApiPublicIdParam()
  @ApiResponse({
    status: 200,
    description: 'Stored parts, ascending by part_number',
    schema: {
      properties: {
        parts: {
          type: 'array',
          items: {
            properties: {
              part_number: { type: 'integer' },
              size_bytes: { type: 'integer' },
              etag: { type: 'string' },
            },
          },
        },
      },
    },
  })
  @ApiUnauthorized()
  @ApiVideoNotFound()
  @ApiNotDraft()
  async listUploadedParts(
    @CurrentUser() user: JwtPayload,
    @Param('publicId') publicId: string,
  ): Promise<UploadedPartsResult> {
    return this.videosService.listUploadedParts(user.sub, publicId);
  }

  @Post(':publicId/upload/complete')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Complete the upload and start processing',
    description:
      'Checks the stored parts on the server, completes the multipart upload, moves the video to processing and enqueues the processing job.',
  })
  @ApiPublicIdParam()
  @ApiResponse({
    status: 202,
    description: 'Processing started',
    schema: {
      properties: {
        public_id: { type: 'string' },
        status: { type: 'string', enum: ['processing'] },
      },
    },
  })
  @ApiUnauthorized()
  @ApiVideoNotFound()
  @ApiResponse({
    status: 409,
    description:
      'INVALID_VIDEO_STATUS — video is not draft; UPLOAD_INCOMPLETE — a part is missing or the sizes do not add up',
    schema: errorEnvelope,
  })
  async completeUpload(
    @CurrentUser() user: JwtPayload,
    @Param('publicId') publicId: string,
  ): Promise<CompleteUploadResult> {
    return this.videosService.completeUpload(user.sub, publicId);
  }

  @Delete(':publicId/upload')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Abort the upload',
    description: 'Aborts the multipart upload and deletes the draft.',
  })
  @ApiPublicIdParam()
  @ApiResponse({ status: 204, description: 'Upload aborted' })
  @ApiUnauthorized()
  @ApiVideoNotFound()
  @ApiNotDraft()
  async abortUpload(
    @CurrentUser() user: JwtPayload,
    @Param('publicId') publicId: string,
  ): Promise<void> {
    await this.videosService.abortUpload(user.sub, publicId);
  }

  @Get(':publicId')
  @ApiOperation({
    summary: 'Get a video owned by the caller',
    description:
      'Owner view of the video and its processing state (draft → processing → ready | failed). thumbnail_url is a presigned URL, present only when the video is ready.',
  })
  @ApiPublicIdParam()
  @ApiResponse({
    status: 200,
    description: 'The video',
    type: VideoResponseDto,
  })
  @ApiUnauthorized()
  @ApiVideoNotFound()
  getVideo(
    @CurrentUser() user: JwtPayload,
    @Param('publicId') publicId: string,
  ): Promise<VideoResponseDto> {
    return this.videosService.getOwnedVideo(user.sub, publicId);
  }

  @Get(':publicId/playback-url')
  @ApiOperation({
    summary: 'Get a presigned playback URL',
    description:
      'Presigned GetObject URL for progressive playback with HTTP Range (206) straight from storage. Owner only; the video must be ready.',
  })
  @ApiPublicIdParam()
  @ApiResponse({
    status: 200,
    description: 'Playback URL and its expiry',
    type: SignedVideoUrlDto,
  })
  @ApiUnauthorized()
  @ApiVideoNotFound()
  @ApiNotReady()
  getPlaybackUrl(
    @CurrentUser() user: JwtPayload,
    @Param('publicId') publicId: string,
  ): Promise<SignedVideoUrlDto> {
    return this.videosService.getPlaybackUrl(user.sub, publicId);
  }

  @Get(':publicId/download-url')
  @ApiOperation({
    summary: 'Get a presigned download URL',
    description:
      'Same as the playback URL, with a signed Content-Disposition: attachment carrying the original file name (RFC 6266). Owner only; the video must be ready.',
  })
  @ApiPublicIdParam()
  @ApiResponse({
    status: 200,
    description: 'Download URL and its expiry',
    type: SignedVideoUrlDto,
  })
  @ApiUnauthorized()
  @ApiVideoNotFound()
  @ApiNotReady()
  getDownloadUrl(
    @CurrentUser() user: JwtPayload,
    @Param('publicId') publicId: string,
  ): Promise<SignedVideoUrlDto> {
    return this.videosService.getDownloadUrl(user.sub, publicId);
  }
}
