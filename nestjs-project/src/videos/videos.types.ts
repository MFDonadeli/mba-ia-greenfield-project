import type { VideoStatus } from './entities/video.entity';

export interface InitiateUploadResult {
  public_id: string;
  status: VideoStatus;
  part_size_bytes: number;
  part_count: number;
  url_ttl_seconds: number;
}

export interface PartUrlsResult {
  urls: { part_number: number; url: string }[];
  expires_at: string;
}

export interface UploadedPartsResult {
  parts: { part_number: number; size_bytes: number; etag: string }[];
}

export interface CompleteUploadResult {
  public_id: string;
  status: VideoStatus;
}

export interface ProcessVideoJobData {
  videoId: string;
}
