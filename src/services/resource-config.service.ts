import { Injectable, OnModuleInit } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { CronJob } from 'cron';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ResourceConfig } from '@app/entities/resource-config.entity';

export type Resource = {
  desc: string;
  def?: string;
  env?: string;
  textarea?: boolean;
  group?: ConfigGroup;
};

export const CONFIG_GROUPS = {
  sheet: 'Sheet lịch',
  kenh: 'Kênh & người nhận',
  chi: 'Req chi',
  nhac: 'Lịch nhắc',
} as const;
export type ConfigGroup = keyof typeof CONFIG_GROUPS;

export const RESOURCES = {
  sheet_id: {
    group: 'sheet',
    desc: 'Google Sheet lịch làm việc (dán ID hoặc link)',
    def: '1CcPJRr9IPs2H3LC9QEVdM1Us3IL1ogduIOpmffXcd9I',
  },
  sheet_name: {
    group: 'sheet',
    desc: 'Tên tab; {year} = tab theo năm, tự sang năm sau khi hết lịch',
    def: 'Lịch làm việc',
  },
  sheet_header_range: {
    group: 'sheet',
    desc: 'Vùng tiêu đề cột',
    def: 'A3:G3',
  },
  sheet_data_range: {
    group: 'sheet',
    desc: 'Vùng dữ liệu, cột đầu là ngày D/M/YYYY',
    def: 'A240:G',
  },
  couples: {
    group: 'sheet',
    desc: 'Cặp vợ chồng "chồng + vợ" (tên như trong lịch), cách nhau ;. Số nào cả hai cùng làm thì tin báo lịch thêm tim 💕',
    def: '',
  },
  ncc8_channel_id: {
    group: 'kenh',
    desc: 'Kênh NCC8 (lịch, nhắc record, confession)',
    env: 'NCC8_CHANNEL_ID',
  },
  audio_channel_id: {
    group: 'kenh',
    desc: 'Kênh nhắc upload audio',
    env: 'NCC8_AUDIO_CHANNEL_ID',
  },
  confession_topic_id: {
    group: 'kenh',
    desc: 'Topic nhận confession (trong kênh NCC8)',
    env: 'CONFESSION_CHANNEL_ID',
  },
  req_channel_id: {
    group: 'kenh',
    desc: 'Kênh nhận *ncc8 req (kênh thường, không phải topic; bot phải là member)',
    def: '',
  },
  admin_user_ids: {
    group: 'kenh',
    desc: 'Admin bot thêm (user ID, cách nhau dấu phẩy). Admin trong env ADMIN_USER_IDS luôn là admin, không gỡ được ở đây',
    def: '',
  },
  error_dm_user_id: {
    group: 'kenh',
    desc: 'User nhận DM khi bot lỗi',
    def: '1803263641638670336',
  },
  member_full_names: {
    group: 'chi',
    desc: 'Tên trong lịch = tên đầy đủ trong req chi, cách nhau bằng ; (thứ tự = thứ tự in)',
    def: '',
    textarea: true,
  },
  rate_btv_k: {
    group: 'chi',
    desc: 'Hỗ trợ MC + Kịch bản mỗi số (nghìn đồng)',
    def: '450',
  },
  rate_ktv_k: {
    group: 'chi',
    desc: 'Hỗ trợ Kỹ thuật mỗi số (nghìn đồng)',
    def: '300',
  },
  schedule_cron: {
    group: 'nhac',
    desc: 'Giờ đăng lịch tuần. Cron "giây phút giờ ngày tháng thứ", giờ VN (0 0 9 * * 1 = 9h thứ 2)',
    def: '0 0 9 * * 1',
  },
  upload_remind_cron: {
    group: 'nhac',
    desc: 'Giờ nhắc upload audio (0 0 10 * * 5 = 10h thứ 6)',
    def: '0 0 10 * * 5',
  },
  upload_remind_text: {
    group: 'nhac',
    desc: 'Nội dung nhắc upload audio (gửi kèm @here vào kênh audio)',
    def: '🔔 Nhắc nhở các bạn NCC8 upload audio cho tuần này nhé!',
    textarea: true,
  },
  record_remind_cron: {
    group: 'nhac',
    desc: 'Giờ nhắc record audio (0 0 20 * * 4 = 20h thứ 5)',
    def: '0 0 20 * * 4',
  },
  record_remind_text: {
    group: 'nhac',
    desc: 'Nội dung nhắc record audio (gửi kèm @here vào kênh NCC8)',
    def: '🔔 Nhắc nhở các bạn NCC8 record audio cho tuần này nhé!',
    textarea: true,
  },
  schedule_message_id: {
    desc: 'Tin lịch gần nhất bot đăng (channel/message), bot tự ghi',
    def: '',
  },
} satisfies Record<string, Resource>;

export type ResourceKey = keyof typeof RESOURCES;

export const TZ = 'Asia/Ho_Chi_Minh';

export function isValidCron(expr: string) {
  if (expr.trim().split(/\s+/).length !== 6) return false;
  try {
    new CronJob(expr, () => {}, null, false, TZ);
    return true;
  } catch {
    return false;
  }
}

@Injectable()
export class ResourceConfigService implements OnModuleInit {
  private overrides = new Map<string, ResourceConfig>();

  constructor(
    @InjectRepository(ResourceConfig)
    private readonly repo: Repository<ResourceConfig>,
    private readonly events: EventEmitter2,
  ) {}

  async onModuleInit() {
    for (const row of await this.repo.find()) this.overrides.set(row.key, row);
  }

  isKey(key: string): key is ResourceKey {
    return Object.prototype.hasOwnProperty.call(RESOURCES, key);
  }

  private ids(list: string) {
    return list.split(/[,;\s]+/).filter(Boolean);
  }

  isRootAdmin(userId: string) {
    return this.ids(process.env.ADMIN_USER_IDS ?? '').includes(userId);
  }

  isAdmin(userId: string) {
    return (
      this.isRootAdmin(userId) ||
      this.ids(this.get('admin_user_ids')).includes(userId)
    );
  }

  get(key: ResourceKey): string {
    const r: Resource = RESOURCES[key];
    return (
      this.overrides.get(key)?.value ??
      (r.env ? process.env[r.env] : r.def) ??
      ''
    );
  }

  getOverride(key: ResourceKey) {
    return this.overrides.get(key);
  }

  async set(key: ResourceKey, value: string, updatedBy: string) {
    const row = await this.repo.save({ key, value, updated_by: updatedBy });
    this.overrides.set(key, row);
    this.events.emit('config.changed', key);
  }

  async reset(key: ResourceKey) {
    await this.repo.delete(key);
    this.overrides.delete(key);
    this.events.emit('config.changed', key);
  }
}
