import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Queue } from 'bullmq';
import { LessThan, Repository } from 'typeorm';
import {
  PROCESS_VIDEO_JOB,
  VIDEO_PROCESSING_QUEUE,
} from '../queue/queue.constants';
import { StorageService } from '../storage/storage.service';
import { Video, VideoStatus } from '../videos/entities/video.entity';
import {
  PROCESS_VIDEO_JOB_OPTIONS,
  processVideoJobId,
} from '../videos/videos.constants';
import type { ProcessVideoJobData } from '../videos/videos.types';
import { ABANDONED_UPLOAD_TTL_HOURS } from './worker.constants';

export interface SweepResult {
  deletedDrafts: number;
  requeuedVideos: number;
}

/** Job states with no live work left: the job id blocks a new `add`. */
const TERMINAL_JOB_STATES = new Set(['completed', 'failed']);

/**
 * Closes the upload and enqueue failure windows (phase-03-videos/TD-11):
 * aborts and deletes abandoned drafts, and re-enqueues `processing` videos
 * that have no live `process-{id}` job (TD-03's commit-then-enqueue crash).
 */
@Injectable()
export class VideosSweepService {
  private readonly logger = new Logger(VideosSweepService.name);

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly storage: StorageService,
    @InjectQueue(VIDEO_PROCESSING_QUEUE)
    private readonly queue: Queue<ProcessVideoJobData>,
  ) {}

  async sweep(now: Date): Promise<SweepResult> {
    const deletedDrafts = await this.deleteAbandonedDrafts(now);
    const requeuedVideos = await this.requeueOrphanedProcessing();
    this.logger.log(
      `Sweep: ${deletedDrafts} abandoned draft(s) deleted, ${requeuedVideos} video(s) re-enqueued`,
    );
    return { deletedDrafts, requeuedVideos };
  }

  private async deleteAbandonedDrafts(now: Date): Promise<number> {
    const cutoff = new Date(
      now.getTime() - ABANDONED_UPLOAD_TTL_HOURS * 60 * 60 * 1000,
    );
    const drafts = await this.videoRepository.find({
      where: { status: VideoStatus.DRAFT, created_at: LessThan(cutoff) },
    });

    let deleted = 0;
    for (const draft of drafts) {
      if (draft.upload_id) {
        await this.storage.abortMultipartUpload(
          draft.storage_key,
          draft.upload_id,
        );
      }
      // Guarded: a draft completed meanwhile is no longer ours to delete.
      const result = await this.videoRepository.delete({
        id: draft.id,
        status: VideoStatus.DRAFT,
      });
      deleted += result.affected ?? 0;
    }
    return deleted;
  }

  private async requeueOrphanedProcessing(): Promise<number> {
    const videos = await this.videoRepository.find({
      select: { id: true },
      where: { status: VideoStatus.PROCESSING },
    });

    let requeued = 0;
    for (const { id } of videos) {
      const jobId = processVideoJobId(id);
      const job = await this.queue.getJob(jobId);
      if (job) {
        const state = await job.getState();
        if (!TERMINAL_JOB_STATES.has(state) && state !== 'unknown') {
          continue; // waiting, delayed or active: still live
        }
        await job.remove();
      }
      await this.queue.add(
        PROCESS_VIDEO_JOB,
        { videoId: id },
        {
          jobId,
          ...PROCESS_VIDEO_JOB_OPTIONS,
          backoff: { ...PROCESS_VIDEO_JOB_OPTIONS.backoff },
        },
      );
      requeued += 1;
    }
    return requeued;
  }
}
