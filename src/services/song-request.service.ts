import { Injectable, Logger } from '@nestjs/common';
import {
  ButtonBuilder,
  ChannelMessage,
  ChannelMessageContent,
  EButtonMessageStyle,
  InteractiveBuilder,
  MezonClient,
} from 'mezon-sdk';
import { MessageButtonClicked } from 'mezon-sdk/dist/cjs/rtapi/realtime';
import { getRandomRequestSuccessReply } from '@app/constants/ncc8-request-replies';
import { extractMessage } from '@app/utils/message';
import { MezonClientService } from './mezon-client.service';
import { Ncc8Service } from './ncc8.service';
import { ResourceConfigService } from './resource-config.service';

type Song = { name: string; link: string; note: string };

function parseRequestArgs(args: string[]) {
  const songLink = args.find((a) => /^https?:\/\//i.test(a)) ?? '';
  const songName = args
    .filter((a) => a !== songLink)
    .join(' ')
    .trim();
  return { songName, songLink };
}

// ButtonBuilder, channels.fetch + channel.send.
@Injectable()
export class SongRequestService {
  static readonly PREFIX = 'req_';
  private readonly SEND = 'req_send';
  private readonly CANCEL = 'req_cancel';
  private readonly NAME = 'req_name';
  private readonly LINK = 'req_link';
  private readonly NOTE = 'req_note';

  private readonly logger = new Logger(SongRequestService.name);
  private readonly client: MezonClient;
  private readonly inFlight = new Set<string>();

  constructor(
    clientService: MezonClientService,
    private readonly cfg: ResourceConfigService,
    private readonly ncc8: Ncc8Service,
  ) {
    this.client = clientService.getClient();
  }

  async open(message: ChannelMessage, args: string[]) {
    const channel = await this.client.channels.fetch(message.channel_id);
    if (!this.cfg.get('req_channel_id')) {
      return channel.sendEphemeral(
        message.sender_id,
        {
          t: '⚠️ Chưa có kênh nhận request. Nhờ admin set req_channel_id trong *ncc8 config.',
        },
        message.id,
      );
    }

    const prefill = parseRequestArgs(args);
    const t = this.ncc8.mintFormToken(message.sender_id);
    const form = new InteractiveBuilder('🎵 NCC8 Song Request')
      .setDescription('Muốn NCC8 phát bài gì? Điền vào rồi bấm Gửi nhé 🎧')
      .addInputField(this.NAME, 'Tên bài hát *', 'Ví dụ: Thiên Lý Ơi', {
        defaultValue: prefill.songName,
      })
      .addInputField(this.LINK, 'Link', 'Ví dụ: https://youtu.be/OrDB4jpA1g8', {
        defaultValue: prefill.songLink,
      })
      .addInputField(this.NOTE, 'Lời nhắn / gửi tặng', 'Không bắt buộc', {
        textarea: true,
      })
      .build();
    const buttons = new ButtonBuilder()
      .addButton(
        `${t}${this.SEND}_${message.id}`,
        'Gửi',
        EButtonMessageStyle.SUCCESS,
      )
      .addButton(
        `${t}${this.CANCEL}_${message.id}`,
        'Huỷ',
        EButtonMessageStyle.SECONDARY,
      )
      .build();

    this.logger.log(
      `[req] open cmdMsg=${message.id} user=${message.sender_id}`,
    );
    return channel.sendEphemeral(
      message.sender_id,
      { embed: [form], components: [{ components: buttons }] },
      message.id,
    );
  }

  async handleClick(p: MessageButtonClicked) {
    const [, action, cmdMsgId] =
      /^(req_send|req_cancel)_(\d+)$/.exec(p.button_id) ?? [];
    if (!action || this.inFlight.has(p.message_id)) return;
    this.inFlight.add(p.message_id);
    try {
      const channel = await this.client.channels.fetch(p.channel_id);
      if (action === this.CANCEL) {
        return await channel.deleteEphemeral(p.user_id, p.message_id);
      }

      const song = await this.readForm(p, cmdMsgId);
      const invalid = !song.name
        ? 'Thiếu tên bài hát.'
        : song.link && !/^https?:\/\/\S+$/i.test(song.link)
          ? 'Link phải bắt đầu bằng http:// hoặc https://'
          : '';
      if (invalid) {
        return await channel.sendEphemeral(
          p.user_id,
          { t: `⚠️ ${invalid}` },
          cmdMsgId,
        );
      }

      const post = this.render(song);
      await channel.deleteEphemeral(p.user_id, p.message_id);
      try {
        const target = await this.client.channels.fetch(
          this.cfg.get('req_channel_id'),
        );
        await target.send(post.content);
        this.logger.log(`[req] sent cmdMsg=${cmdMsgId} user=${p.user_id}`);
      } catch (error) {
        this.ncc8.ncc8Log(
          error,
          'Error sending song request (*ncc8 req):',
          post.t,
        );
        return await channel.sendEphemeral(
          p.user_id,
          {
            t: '⚠️ Chưa gửi được request lên kênh, admin đã nhận nội dung và sẽ chuyển giúp bạn.',
          },
          cmdMsgId,
        );
      }
      const cmd = await channel.messages.fetch(cmdMsgId).catch(() => null);
      await cmd?.reply({ t: getRandomRequestSuccessReply() });
    } catch (error) {
      this.ncc8.ncc8Log(error, 'Error handling *ncc8 req click:');
    } finally {
      this.inFlight.delete(p.message_id);
    }
  }

  private async readForm(
    p: MessageButtonClicked,
    cmdMsgId: string,
  ): Promise<Song> {
    let v: Record<string, unknown> = {};
    try {
      v = JSON.parse(p.extra_data || '{}') ?? {};
    } catch {}
    const str = (k: string) =>
      typeof v[k] === 'string' ? (v[k] as string).trim() : '';
    let song: Song = {
      name: str(this.NAME),
      link: str(this.LINK),
      note: str(this.NOTE),
    };
    if (!song.name || !song.link) {
      const cmd = await (
        await this.client.channels.fetch(p.channel_id)
      ).messages
        .fetch(cmdMsgId)
        .catch(() => null);
      const [, args] = extractMessage(cmd?.content?.t ?? '');
      const prefill = parseRequestArgs(((args as string[]) ?? []).slice(1));
      song = {
        ...song,
        name: song.name || prefill.songName,
        link: song.link || prefill.songLink,
      };
    }
    return song;
  }

  render(song: Song): { content: ChannelMessageContent; t: string } {
    const b = new InteractiveBuilder('🎵 Song Request').addField(
      '🎶 Bài hát',
      song.name,
    );
    if (song.link) b.addField('🔗 Link', song.link);
    if (song.note) b.addField('💬 Lời nhắn', song.note);
    const yt =
      /(?:youtu\.be\/|youtube\.com\/(?:watch\?v=|shorts\/|embed\/))([\w-]{11})/i.exec(
        song.link,
      )?.[1];
    if (yt) b.setThumbnail(`https://img.youtube.com/vi/${yt}/hqdefault.jpg`);
    const embed = b.build();
    embed.color = '#E91E63';
    if (song.link) embed.url = song.link;
    embed.footer = { text: 'NCC8 Radio · *ncc8 req để gửi bài' };

    const t = [
      `🎵 Song Request`,
      song.name,
      song.link,
      song.note && `💬 ${song.note}`,
    ]
      .filter(Boolean)
      .join('\n');
    return { content: { embed: [embed] }, t };
  }
}
