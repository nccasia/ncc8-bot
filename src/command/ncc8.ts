import { ChannelMessage } from 'mezon-sdk';
import { Logger } from '@nestjs/common';
import { Command } from '@app/decorators/command.decorator';
import { CommandMessage } from '@app/command/common/command.abstract';
import { Ncc8Service } from '@app/services/ncc8.service';
import { SongRequestService } from '@app/services/song-request.service';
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
    private readonly songRequest: SongRequestService,
  ) {
    super();
  }

  async execute(args: string[], message: ChannelMessage) {
    const command = args[0];

    switch (command) {
      case 'schedule':
        return this.handleSchedule(args[1], message);

      case 'confession':
        await this.ncc8Service.openConfessionForm(message);
        break;

      case 'request':
      case 'req':
        await this.songRequest.open(message, args.slice(1));
        break;

      case 'config':
        return this.handleConfig(args.slice(1), message);

      case 'chi':
        if (!this.cfg.isAdmin(message.sender_id)) {
          return this.reply('⛔ Chỉ admin mới dùng được lệnh này.', message);
        }
        await this.ncc8Service.openChiForm(message, args.slice(1));
        break;

      case 'help':
        return this.handleHelp(message);
      default:
        break;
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
    if (!this.cfg.isAdmin(message.sender_id)) {
      this.logger.warn(`[config] denied user=${message.sender_id}`);
      return this.reply(
        `⛔ Chỉ admin mới dùng được lệnh này.\nID của bạn: ${message.sender_id}`,
        message,
      );
    }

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

  handleHelp(message: ChannelMessage) {
    let ncc8PrivateCmd = '';
    if (message.channel_id === this.cfg.get('ncc8_channel_id')) {
      ncc8PrivateCmd =
        `*ncc8 schedule: Nhắc nhở lịch làm việc hàng tuần của NCC8\n` +
        `*ncc8 schedule view: Xem lịch tuần này (không tag)\n`;
    }
    if (this.cfg.isAdmin(message.sender_id)) {
      ncc8PrivateCmd +=
        `*ncc8 schedule sync | delete: Cập nhật / xoá tin lịch đã đăng - admin\n` +
        `*ncc8 config [key value]: Mở form quản lý tài nguyên (sheet, channel...) - admin\n` +
        `*ncc8 config reset <key>: Đưa tài nguyên về mặc định - admin\n` +
        `*ncc8 chi [tháng/năm]: Tạo req chi hỗ trợ thành viên theo lịch - admin\n`;
    }
    const messageContent =
      `**Available Commands:**\n` +
      `*ncc8 confession: Mở form gửi confession đến NCC8 (ẩn danh)\n` +
      `*ncc8 req [tên bài] [link]: Request bài hát cho NCC8, kèm lời nhắn (hoặc *ncc8 request)\n` +
      `*ncc8 help: Hiển thị trợ giúp\n` +
      ncc8PrivateCmd;

    return this.reply(messageContent, message);
  }
}
