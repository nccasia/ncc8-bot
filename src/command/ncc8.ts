import { ChannelMessage } from 'mezon-sdk';
import { Logger } from '@nestjs/common';
import { Command } from '@app/decorators/command.decorator';
import { CommandMessage } from '@app/command/common/command.abstract';
import { Ncc8Service } from '@app/services/ncc8.service';
import { FormsService } from '@app/services/forms.service';
import { ReminderService } from '@app/services/reminder.service';
import {
  RESOURCES,
  ResourceConfigService,
} from '@app/services/resource-config.service';

@Command('ncc8', {})
export class InternalScheduleCommand extends CommandMessage {
  private readonly logger = new Logger(InternalScheduleCommand.name);

  constructor(
    private readonly ncc8Service: Ncc8Service,
    private readonly cfg: ResourceConfigService,
    private readonly forms: FormsService,
    private readonly reminders: ReminderService,
  ) {
    super();
  }

  // Subcommand table: execute() and help both read it, so a new command is one entry.
  private readonly commands: {
    name: string;
    usage: string;
    desc: string;
    admin?: boolean;
    ncc8Only?: boolean;
    run: (args: string[], message: ChannelMessage) => unknown;
  }[] = [
    {
      name: 'schedule',
      usage: 'schedule [view | sync | delete]',
      desc: 'Đăng / xem / cập nhật / xoá tin lịch tuần (sync, delete: admin)',
      ncc8Only: true,
      run: (args, m) => this.handleSchedule(args[0], m),
    },
    {
      name: 'config',
      usage: 'config [key value | reset <key>]',
      desc: 'Sửa tài nguyên: sheet, kênh, vai trò req chi, câu chữ',
      admin: true,
      run: (args, m) => this.handleConfig(args, m),
    },
    {
      name: 'chi',
      usage: 'chi [tháng/năm]',
      desc: 'Tạo req chi hỗ trợ thành viên theo lịch',
      admin: true,
      run: (args, m) => this.ncc8Service.openChiForm(m, args),
    },
    {
      name: 'remind',
      usage: 'remind [add | edit <id> | del <id> | test <id>]',
      desc: 'Quản lý lịch nhắc',
      admin: true,
      run: (args, m) => this.handleRemind(args, m),
    },
    {
      name: 'form',
      usage: 'form [add | edit <tên> | del <tên>]',
      desc: 'Quản lý form (*ncc8 req, *ncc8 confession...)',
      admin: true,
      run: (args, m) => this.handleForm(args, m),
    },
    {
      name: 'text',
      usage: 'text [tên] [add <câu> | del <số>]',
      desc: 'Sửa danh sách câu bot trả lời ngẫu nhiên',
      admin: true,
      run: async (args, m) =>
        this.reply(await this.forms.text(args, await this.username(m)), m),
    },
    {
      name: 'help',
      usage: 'help',
      desc: 'Hiển thị trợ giúp',
      run: (_, m) => this.handleHelp(m),
    },
  ];

  async execute(args: string[], message: ChannelMessage) {
    const [name, ...rest] = args;
    const cmd = this.commands.find((c) => c.name === name);
    if (cmd) {
      if (cmd.admin && !this.cfg.isAdmin(message.sender_id)) {
        this.logger.warn(`[${name}] denied user=${message.sender_id}`);
        return this.reply(
          `⛔ Chỉ admin mới dùng được lệnh này.\nID của bạn: ${message.sender_id}`,
          message,
        );
      }
      return cmd.run(rest, message);
    }
    const form = name && this.forms.find(name);
    if (form) await this.forms.open(form, message, rest);
  }

  private async username(message: ChannelMessage) {
    return message.username || message.sender_id;
  }

  private async handleRemind([action, id]: string[], message: ChannelMessage) {
    switch (action) {
      case undefined:
        return this.reply(this.reminders.listText(), message);
      case 'add':
        await this.reminders.openEditor(message);
        return;
      case 'edit':
        await this.reminders.openEditor(message, id);
        return;
      case 'del':
        return this.reply(
          await this.reminders.remove(id, await this.username(message)),
          message,
        );
      case 'test':
        return this.reply(await this.reminders.test(id), message);
      default:
        return this.reply(
          '*ncc8 remind [add | edit <id> | del <id> | test <id>]',
          message,
        );
    }
  }

  private async handleForm([action, name]: string[], message: ChannelMessage) {
    switch (action) {
      case undefined:
        return this.reply(this.forms.listText(), message);
      case 'add':
        await this.forms.openEditor(message);
        return;
      case 'edit':
        await this.forms.openEditor(message, name);
        return;
      case 'del':
        return this.reply(
          await this.forms.remove(name, await this.username(message)),
          message,
        );
      default:
        return this.reply('*ncc8 form [add | edit <tên> | del <tên>]', message);
    }
  }

  private reply(messageContent: string, message: ChannelMessage) {
    return this.replyMessageGenerate(
      {
        messageContent,
        mk: [{ type: 'pre', s: 0, e: messageContent.length }],
      },
      message,
    );
  }

  private async handleSchedule(
    action: string | undefined,
    message: ChannelMessage,
  ) {
    const isAdmin = this.cfg.isAdmin(message.sender_id);
    const inNcc8 = message.channel_id === this.cfg.get('ncc8_channel_id');

    switch (action) {
      case undefined:
        if (inNcc8) this.ncc8Service.sendWorkSchedule();
        return;

      case 'view':
        if (!inNcc8 && !isAdmin) return;
        return this.reply(await this.ncc8Service.previewSchedule(), message);

      case 'sync':
      case 'delete': {
        if (!isAdmin) {
          return this.reply('⛔ Chỉ admin mới dùng được lệnh này.', message);
        }
        try {
          if (action === 'sync') {
            await this.ncc8Service.syncWorkSchedule();
            return this.reply(
              '✅ Đã cập nhật tin lịch theo sheet mới nhất (không tag lại @here).',
              message,
            );
          }
          await this.ncc8Service.deleteWorkSchedule();
          return this.reply(
            '🗑️ Đã xoá tin lịch. Gõ *ncc8 schedule trong kênh NCC8 để đăng lại (có @here).',
            message,
          );
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          return this.reply(`⚠️ Không ${action} được: ${reason}`, message);
        } finally {
          this.logger.log(`[schedule] ${action} by=${message.sender_id}`);
        }
      }

      default:
        return this.reply(
          `*ncc8 schedule         Đăng lịch tuần này (@here, trong kênh NCC8)\n` +
            `*ncc8 schedule view    Xem lịch tuần này (không tag)\n` +
            `*ncc8 schedule sync    Cập nhật tin lịch đã đăng theo sheet (admin)\n` +
            `*ncc8 schedule delete  Xoá tin lịch đã đăng (admin)`,
          message,
        );
    }
  }

  private async handleConfig(args: string[], message: ChannelMessage) {
    if (args[0] !== 'reset') {
      await this.ncc8Service.openConfigForm(message, args);
      return;
    }

    const key = args[1];
    if (!key || !this.cfg.isKey(key)) {
      return this.reply(
        `Key không hợp lệ. Các key: ${Object.keys(RESOURCES).join(', ')}`,
        message,
      );
    }
    if (key === 'admin_user_ids' && !this.cfg.isRootAdmin(message.sender_id)) {
      return this.reply(
        `⛔ Chỉ admin gốc (env ADMIN_USER_IDS) được sửa admin_user_ids.`,
        message,
      );
    }
    await this.cfg.reset(key);
    this.logger.log(`[config] reset ${key} by=${message.sender_id}`);
    return this.reply(
      `✅ ${key} đã về mặc định: ${this.cfg.get(key) || '(trống)'}`,
      message,
    );
  }

  async handleHelp(message: ChannelMessage) {
    const isAdmin = this.cfg.isAdmin(message.sender_id);
    const inNcc8 = message.channel_id === this.cfg.get('ncc8_channel_id');
    const forms = this.forms
      .list()
      .map(
        (f) =>
          `*ncc8 ${f.name}: ${f.title}${f.aliases.length ? ` (hoặc ${f.aliases.join(', ')})` : ''}`,
      );
    const builtins = this.commands
      .filter(
        (c) => (!c.admin || isAdmin) && (!c.ncc8Only || inNcc8 || isAdmin),
      )
      .map((c) => `*ncc8 ${c.usage}: ${c.desc}${c.admin ? ' - admin' : ''}`);
    // Only the asker sees it, so help does not clutter the channel.
    return this.ncc8Service.ephemeral(
      message,
      ['**Available Commands:**', ...forms, ...builtins].join('\n'),
    );
  }
}
