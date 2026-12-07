import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { Interval, SchedulerRegistry } from '@nestjs/schedule';
import { CronJob, CronTime } from 'cron';
import { DateTime } from 'luxon';
import { MezonClientService } from './mezon-client.service';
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
  private offlineMinutes = 0;
  private lastCatchUp = 0;

  constructor(
    private readonly clientService: MezonClientService,
    private readonly ncc8Service: Ncc8Service,
    private readonly cfg: ResourceConfigService,
    private readonly registry: SchedulerRegistry,
  ) {
    this.jobs = {
      schedule_cron: () => void this.ncc8Service.sendWorkSchedule(),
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

  // The SDK can stop reconnecting and leave the bot running but offline (it did 05-07/12).
  // After 5 minutes offline, exit so systemd (Restart=always) starts a fresh login.
  @Interval(60_000)
  async watchdog() {
    if (!this.isOnline()) {
      this.offlineMinutes++;
      this.logger.warn(`[watchdog] offline ${this.offlineMinutes} min`);
      if (this.offlineMinutes >= 5) {
        this.logger.error('[watchdog] still offline, exiting for a restart');
        process.exit(1);
      }
      return;
    }
    this.offlineMinutes = 0;
    await this.catchUpSchedule();
  }

  private isOnline() {
    try {
      const sm = (
        this.clientService.getClient() as unknown as {
          socketManager: { getSocket(): { isOpen(): boolean } };
        }
      ).socketManager;
      return sm.getSocket().isOpen();
    } catch {
      return false;
    }
  }

  // Post the weekly schedule if its cron fired in the last 12h and nothing was posted since.
  // Leaves the first 2 minutes to the cron job itself; retries at most every 10 minutes.
  private async catchUpSchedule() {
    const now = DateTime.now();
    let fire: DateTime;
    try {
      fire = new CronTime(this.cfg.get('schedule_cron'), TZ).getNextDateFrom(
        now.minus({ hours: 12 }),
      );
    } catch {
      return;
    }
    const sinceFire = now.toMillis() - fire.toMillis();
    if (sinceFire < 2 * 60_000) return;
    if (Number(this.cfg.get('schedule_sent_at')) >= fire.toMillis()) return;
    if (now.toMillis() - this.lastCatchUp < 10 * 60_000) return;
    this.lastCatchUp = now.toMillis();
    this.logger.warn(`[cron] schedule missed at ${fire.toISO()}, posting now`);
    await this.ncc8Service.sendWorkSchedule();
  }
}
