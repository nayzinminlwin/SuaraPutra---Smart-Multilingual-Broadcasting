import type { AnnouncementRepository } from '../database/repositories/announcement.repo.js';
import type { DeliveryJobRepository } from '../database/repositories/delivery-job.repo.js';
import type { DeliveryEventLogger } from './event-logger.js';

export class AnnouncementReconciler {
  constructor(
    private readonly jobs: Pick<DeliveryJobRepository, 'findById' | 'listForAnnouncement'>,
    private readonly announcements: Pick<AnnouncementRepository, 'findById' | 'updateStatus'>,
    private readonly events: Pick<DeliveryEventLogger, 'logAnnouncementStateChanged'>,
    private readonly onAnnouncementTerminal?: (announcementId: string) => void
  ) {}

  reconcileAnnouncementStatus(jobId: string): void {
    const job = this.jobs.findById(jobId);
    if (!job) throw new Error(`Delivery job not found: ${jobId}`);
    const jobs = this.jobs.listForAnnouncement(job.announcementId);
    if (jobs.some(candidate =>
      candidate.status === 'pending' || candidate.status === 'sending' || candidate.status === 'retry_wait'
    )) return;
    const status = jobs.every(candidate => candidate.status === 'sent')
      ? 'completed'
      : 'partial_failure';
    const announcement = this.announcements.findById(job.announcementId);
    if (announcement && announcement.status !== status) {
      this.announcements.updateStatus(job.announcementId, status);
      this.events.logAnnouncementStateChanged(job.announcementId, status, jobs.length);
    }
    if (announcement) this.onAnnouncementTerminal?.(announcement.id);
  }
}
