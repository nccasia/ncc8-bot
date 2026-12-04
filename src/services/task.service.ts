import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { SchedulerRegistry } from '@nestjs/schedule';
import { CronJob } from 'cron';
import { Ncc8Service } from './ncc8.service';
import {
  ResourceConfigService,
  ResourceKey,
  TZ,
} from './resource-config.service';

@Injectable()
export class TasksService implements OnApplicationBootstrap {
  private readonly logger = new Logger(TasksService.name);
  private readonly jobs: Partial<Record<ResourceKey, () => void>>;

  constructor(
    private readonly ncc8Service: Ncc8Service,
    private readonly cfg: ResourceConfigService,
    private readonly registry: SchedulerRegistry,
  ) {
    this.jobs = {
      schedule_cron: () => void this.ncc8Service.sendWorkSchedule(),
      upload_remind_cron: () => void this.ncc8Service.remindUploadNcc8Audio(),
      record_remind_cron: () => void this.ncc8Service.remindRecordNcc8Audio(),
    };
  }

  onApplicationBootstrap() {
    for (const key of Object.keys(this.jobs) as ResourceKey[]) this.load(key);
  }

  @OnEvent('config.changed')
  onConfigChanged(key: ResourceKey) {
    if (this.jobs[key]) this.load(key);
  }

  private load(key: ResourceKey) {
    if (this.registry.doesExist('cron', key)) this.registry.deleteCronJob(key);
    const expr = this.cfg.get(key);
    try {
      const job = new CronJob(expr, this.jobs[key], null, true, TZ);
      this.registry.addCronJob(key, job as never);
      this.logger.log(`[cron] ${key}="${expr}" next=${job.nextDate().toISO()}`);
    } catch (e) {
      this.logger.error(`[cron] ${key}="${expr}" invalid, job off: ${e}`);
    }
  }
}
