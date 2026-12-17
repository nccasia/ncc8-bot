import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { SchedulerRegistry } from '@nestjs/schedule';
import { CronJob } from 'cron';
import {
  ButtonBuilder,
  ChannelMessage,
  EButtonMessageStyle,
  InteractiveBuilder,
  MezonClient,
} from 'mezon-sdk';
import { MessageButtonClicked } from 'mezon-sdk/dist/cjs/rtapi/realtime';
import { MezonClientService } from './mezon-client.service';
import { Ncc8Service } from './ncc8.service';
import {
  ResourceConfigService,
  TZ,
  describeCron,
  isValidCron,
} from './resource-config.service';

export type Reminder = {
  id: string;
  cron: string;
  channel: string;
  topic: string;
  text: string;
  here: boolean;
};

const JOB = 'remind:';
const yes = (v: string) => /^(có|co|yes|y|true|1)$/i.test(v.trim());

@Injectable()
export class ReminderService implements OnApplicationBootstrap {
  private readonly logger = new Logger(ReminderService.name);
  private readonly client: MezonClient;
  private readonly IN = 'rm_in_';

  constructor(
    clientService: MezonClientService,
    private readonly cfg: ResourceConfigService,
    private readonly ncc8: Ncc8Service,
    private readonly registry: SchedulerRegistry,
  ) {
    this.client = clientService.getClient();
  }

  async onApplicationBootstrap() {
    if (!this.cfg.raw('reminders')) await this.seed();
    this.load();
  }

  // First run: carry over the two old fixed reminders, keeping any edits made through *ncc8 config.
  private async seed() {
    const old = (k: string, def: string) => this.cfg.raw(k) ?? def;
    const list: Reminder[] = [
      {
        id: '1',
        cron: old('upload_remind_cron', '0 0 10 * * 5'),
        channel: old(
          'audio_channel_id',
          process.env.NCC8_AUDIO_CHANNEL_ID ?? '',
        ),
        topic: '',
        text: old(
          'upload_remind_text',
          '🔔 Nhắc nhở các bạn NCC8 upload audio cho tuần này nhé!',
        ),
        here: true,
      },
      {
        id: '2',
        cron: old('record_remind_cron', '0 0 20 * * 4'),
        channel: this.cfg.get('ncc8_channel_id'),
        topic: '',
        text: old(
          'record_remind_text',
          '🔔 Nhắc nhở các bạn NCC8 record audio cho tuần này nhé!',
        ),
        here: true,
      },
    ];
    await this.cfg.setJson('reminders', list, 'bot');
    this.logger.log('[remind] seeded from old fixed reminders');
  }

  list(): Reminder[] {
    return this.cfg.json<Reminder[]>('reminders', []);
  }

  @OnEvent('config.changed')
  onConfigChanged(key: string) {
    if (key === 'reminders') this.load();
  }

  private load() {
    for (const name of this.registry.getCronJobs().keys()) {
      if (name.startsWith(JOB)) this.registry.deleteCronJob(name);
    }
    for (const r of this.list()) {
      try {
        const job = new CronJob(
          r.cron,
          () => void this.send(r),
          null,
          true,
          TZ,
        );
        this.registry.addCronJob(JOB + r.id, job as never);
        this.logger.log(
          `[remind] #${r.id} "${r.cron}" next=${job.nextDate().toISO()}`,
        );
      } catch (e) {
        this.logger.error(
          `[remind] #${r.id} "${r.cron}" invalid, skipped: ${e}`,
        );
      }
    }
  }

  async send(r: Reminder) {
    try {
      await this.ncc8.sendTo(
        r.channel,
        { t: r.text },
        {
          mentions: r.here ? [{ username: 'here' }] : [],
          here: r.here,
          topic: r.topic,
        },
      );
    } catch (error) {
      this.ncc8.ncc8Log(error, `Error sending reminder #${r.id}:`, r.text);
    }
  }

  // ---------- admin: *ncc8 remind ----------

  listText() {
    const list = this.list();
    if (!list.length) return 'Chưa có lịch nhắc nào. Thêm: *ncc8 remind add';
    return list
      .map((r) => {
        return (
          `#${r.id} · ${r.cron} → ${describeCron(r.cron)}\n` +
          `  kênh ${r.channel}${r.topic ? ` / topic ${r.topic}` : ''}${r.here ? ' · @here' : ''}\n` +
          `  ${r.text.split('\n')[0]}`
        );
      })
      .join('\n');
  }

  async remove(id: string, by: string) {
    const list = this.list();
    if (!list.some((r) => r.id === id)) return `Không có lịch nhắc #${id}.`;
    await this.cfg.setJson(
      'reminders',
      list.filter((r) => r.id !== id),
      by,
    );
    return `🗑️ Đã xoá lịch nhắc #${id}.`;
  }

  async test(id: string) {
    const r = this.list().find((x) => x.id === id);
    if (!r) return `Không có lịch nhắc #${id}.`;
    await this.send(r);
    return `📤 Đã gửi thử #${id} vào kênh ${r.channel}.`;
  }

  async openEditor(message: ChannelMessage, id?: string) {
    const channel = await this.client.channels.fetch(message.channel_id);
    const r = id ? this.list().find((x) => x.id === id) : undefined;
    if (id && !r) {
      return channel.sendEphemeral(
        message.sender_id,
        { t: `Không có lịch nhắc #${id}.` },
        message.id,
      );
    }
    const b = new InteractiveBuilder(
      r ? `Sửa lịch nhắc #${r.id}` : 'Thêm lịch nhắc',
    )
      .setDescription(
        'Giờ theo cron 6 phần "giây phút giờ ngày tháng thứ", giờ VN (thứ: 0 hoặc 7 = CN, 1 = thứ 2).\n' +
          'Ví dụ: 0 30 20 * * 4 = 20:30 thứ 5 · 0 0 9 * * 1-5 = 9:00 thứ 2 đến thứ 6 · 0 0 8 1 * * = 8:00 ngày 1 hằng tháng' +
          (r ? `\nHiện tại: ${describeCron(r.cron)}` : ''),
      )
      .addInputField(`${this.IN}cron`, 'Giờ nhắc (cron)', '0 0 10 * * 5', {
        defaultValue: r?.cron ?? '',
      })
      .addInputField(`${this.IN}channel`, 'Kênh (ID)', 'bot phải là member', {
        defaultValue: r?.channel ?? this.cfg.get('ncc8_channel_id'),
      })
      .addInputField(
        `${this.IN}topic`,
        'Topic (ID)',
        'trống = gửi thẳng vào kênh',
        { defaultValue: r?.topic ?? '' },
      )
      .addInputField(`${this.IN}text`, 'Nội dung', '🔔 Nhắc nhở...', {
        defaultValue: r?.text ?? '',
        textarea: true,
      })
      .addInputField(`${this.IN}here`, 'Tag @here?', 'có / không', {
        defaultValue: r ? (r.here ? 'có' : 'không') : 'có',
      });
    const t = this.ncc8.mintFormToken(message.sender_id);
    const target = r?.id ?? 'NEW';
    const buttons = new ButtonBuilder()
      .addButton(
        `${t}rm_save_${target}_${message.id}`,
        'Save',
        EButtonMessageStyle.SUCCESS,
      )
      .addButton(
        `${t}rm_cancel_${target}_${message.id}`,
        'Cancel',
        EButtonMessageStyle.DANGER,
      )
      .build();
    return channel.sendEphemeral(
      message.sender_id,
      { embed: [b.build()], components: [{ components: buttons }] },
      message.id,
    );
  }

  async handleClick(p: MessageButtonClicked) {
    if (!this.cfg.isAdmin(p.user_id)) return;
    const [, action, target, cmdMsgId] =
      /^rm_(save|cancel)_([A-Za-z0-9]+)_(\d+)$/.exec(p.button_id) ?? [];
    const channel = await this.client.channels.fetch(p.channel_id);
    if (action === 'cancel')
      return channel.deleteEphemeral(p.user_id, p.message_id);

    const list = this.list();
    const old = list.find((r) => r.id === target);
    let raw: Record<string, unknown> = {};
    try {
      raw = JSON.parse(p.extra_data || '{}') ?? {};
    } catch {
      raw = {};
    }
    // Untouched inputs may be absent from extra_data: keep the old value.
    const get = (k: string, fallback: string) => {
      const v = raw[`${this.IN}${k}`];
      return typeof v === 'string' ? v.trim() : fallback;
    };
    const next: Reminder = {
      id:
        old?.id ??
        String(Math.max(0, ...list.map((r) => Number(r.id) || 0)) + 1),
      cron: get('cron', old?.cron ?? ''),
      channel: get('channel', old?.channel ?? this.cfg.get('ncc8_channel_id')),
      topic: get('topic', old?.topic ?? ''),
      text: get('text', old?.text ?? ''),
      here: yes(get('here', old ? (old.here ? 'có' : 'không') : 'có')),
    };
    const error = !isValidCron(next.cron)
      ? `Cron "${next.cron}" không hợp lệ (cần 6 phần: giây phút giờ ngày tháng thứ)`
      : !next.text
        ? 'Thiếu nội dung'
        : next.topic && !/^\d+$/.test(next.topic)
          ? 'Topic phải là ID (số) hoặc để trống'
          : !(await this.ncc8.canFetchChannel(next.channel))
            ? `Bot không truy cập được kênh ${next.channel}`
            : '';
    if (error)
      return channel.sendEphemeral(
        p.user_id,
        { t: `❌ ${error}. Chưa lưu, sửa rồi bấm Save lại.` },
        cmdMsgId,
      );

    const by =
      (await this.client.users.fetch(p.user_id).catch(() => null))?.username ||
      p.user_id;
    await this.cfg.setJson(
      'reminders',
      old ? list.map((r) => (r === old ? next : r)) : [...list, next],
      by,
    );
    this.logger.log(
      `[remind] ${old ? 'edit' : 'add'} #${next.id} by=${p.user_id}`,
    );
    await channel.deleteEphemeral(p.user_id, p.message_id);
    const cmd = await channel.messages.fetch(cmdMsgId).catch(() => null);
    await cmd?.reply({
      t:
        `✅ Đã lưu lịch nhắc #${next.id}: ${describeCron(next.cron)}\n` +
        `Gửi thử: *ncc8 remind test ${next.id}`,
    });
  }
}
