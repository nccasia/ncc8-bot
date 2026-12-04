import { Injectable, OnModuleInit } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { CronJob } from 'cron';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ResourceConfig } from '@app/entities/resource-config.entity';
import { COUPLE_LINES } from '@app/constants/ncc8-couple-lines';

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
  nhac: 'Lịch đăng',
  chu: 'Câu chữ',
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
    desc: 'Kênh NCC8 (đăng lịch tuần, *ncc8 schedule)',
    env: 'NCC8_CHANNEL_ID',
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
  chi_roles: {
    group: 'chi',
    desc: 'Vai trò được hỗ trợ: "từ khoá cột = đơn giá (nghìn đồng) = nhãn", cách nhau ;. Cột có tiêu đề chứa từ khoá được tính cho vai trò đó',
    def: 'Biên tập = 450 = MC + Kịch bản; Kỹ thuật = 300 = Kỹ thuật',
    textarea: true,
  },
  schedule_cron: {
    group: 'nhac',
    desc: 'Giờ đăng lịch tuần. Cron "giây phút giờ ngày tháng thứ", giờ VN (0 0 9 * * 1 = 9h thứ 2)',
    def: '0 0 9 * * 1',
  },
  schedule_title: {
    group: 'chu',
    desc: 'Dòng đầu tin lịch tuần',
    def: '### Lịch làm việc NCC8 tuần này',
  },
  chi_intro: {
    group: 'chu',
    desc: 'Câu mở đầu req chi; {month} = tháng',
    def: 'Em gửi lại danh sách những thành viên NCC8 nhận hỗ trợ tháng {month} này ạ.',
    textarea: true,
  },
  // JSON, edited through their own commands (too big for the 4KB config form)
  reminders: {
    desc: 'Lịch nhắc (*ncc8 remind)',
    def: '[]',
  },
  forms: {
    desc: 'Form người dùng (*ncc8 form)',
    def: '',
  },
  couple_lines: {
    desc: 'Câu chúc khi vợ chồng cùng lên sóng (*ncc8 text couple_lines)',
    def: JSON.stringify(COUPLE_LINES),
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

  // Override of any key, including ones no longer in RESOURCES (used to migrate old settings).
  raw(key: string): string | undefined {
    return this.overrides.get(key)?.value;
  }

  json<T>(key: ResourceKey, fallback: T): T {
    try {
      return (JSON.parse(this.get(key)) as T) ?? fallback;
    } catch {
      return fallback;
    }
  }

  setJson(key: ResourceKey, value: unknown, updatedBy: string) {
    return this.set(key, JSON.stringify(value), updatedBy);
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
