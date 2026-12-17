import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import {
  ButtonBuilder,
  ChannelMessage,
  ChannelMessageContent,
  EButtonMessageStyle,
  EMarkdownType,
  InteractiveBuilder,
  MezonClient,
} from 'mezon-sdk';
import { MessageButtonClicked } from 'mezon-sdk/dist/cjs/rtapi/realtime';
import { REQUEST_SUCCESS_REPLIES } from '@app/constants/ncc8-request-replies';
import { extractMessage } from '@app/utils/message';
import { MezonClientService } from './mezon-client.service';
import { Ncc8Service, pick } from './ncc8.service';
import { ResourceConfigService } from './resource-config.service';

export type FormField = {
  id: string;
  label: string;
  placeholder?: string;
  required?: boolean;
  textarea?: boolean;
  link?: boolean;
};

// A user-facing form: `*ncc8 <name>` opens it, Send posts an embed to channel/topic.
export type FormDef = {
  name: string;
  aliases: string[];
  title: string;
  description: string;
  fields: FormField[];
  channel: string;
  topic: string;
  postTitle: string;
  anonymous: boolean;
  color: string;
  replies: string[];
  cancelReplies: string[];
};

// Built-in subcommands; a form cannot take these names.
export const RESERVED = [
  'schedule',
  'config',
  'chi',
  'help',
  'form',
  'remind',
  'text',
  'on',
  'off',
];

const NAME_RE = /^[a-z0-9-]+$/;
const YT_RE =
  /(?:youtu\.be\/|youtube\.com\/(?:watch\?v=|shorts\/|embed\/))([\w-]{11})/i;
const yes = (v: string) => /^(có|co|yes|y|true|1)$/i.test(v.trim());

@Injectable()
export class FormsService implements OnApplicationBootstrap {
  private readonly logger = new Logger(FormsService.name);
  private readonly client: MezonClient;
  private readonly IN = 'f_in_';
  private readonly ED = 'fe_in_';

  constructor(
    clientService: MezonClientService,
    private readonly cfg: ResourceConfigService,
    private readonly ncc8: Ncc8Service,
  ) {
    this.client = clientService.getClient();
  }

  // First run: snapshot the two old hard-coded forms (and their old channel settings) into DB.
  async onApplicationBootstrap() {
    if (this.cfg.raw('forms')) return;
    await this.cfg.setJson('forms', this.defaults(), 'bot');
    this.logger.log('[form] seeded default forms');
  }

  private defaults(): FormDef[] {
    return [
      {
        name: 'req',
        aliases: ['request'],
        title: '🎵 NCC8 Song Request',
        description: 'Muốn NCC8 phát bài gì? Điền vào rồi bấm Gửi nhé 🎧',
        fields: [
          {
            id: 'song',
            label: '🎶 Tên bài hát',
            placeholder: 'Ví dụ: Thiên Lý Ơi',
            required: true,
          },
          {
            id: 'link',
            label: '🔗 Link',
            placeholder: 'Ví dụ: https://youtu.be/OrDB4jpA1g8',
            link: true,
          },
          {
            id: 'note',
            label: '💬 Lời nhắn / gửi tặng',
            placeholder: 'Không bắt buộc',
            textarea: true,
          },
        ],
        channel: this.cfg.raw('req_channel_id') ?? '',
        topic: '',
        postTitle: '🎵 Song Request',
        anonymous: true,
        color: '#E91E63',
        replies: REQUEST_SUCCESS_REPLIES,
        cancelReplies: [],
      },
      {
        name: 'confession',
        aliases: [],
        title: '💌 NCC8 Confession',
        description:
          'Nơi bạn có thể gửi confession ẩn danh đến NCC8. Hãy chia sẻ những suy nghĩ, tâm sự của bạn nhé! ❤️',
        fields: [
          {
            id: 'content',
            label: 'Nội dung confession',
            placeholder: 'Nhập confession của bạn tại đây...',
            required: true,
            textarea: true,
          },
        ],
        channel: this.cfg.get('ncc8_channel_id'),
        topic:
          this.cfg.raw('confession_topic_id') ??
          process.env.CONFESSION_CHANNEL_ID ??
          '',
        postTitle: '💌 New Confession',
        anonymous: true,
        color: '#9B59B6',
        replies: [
          'Confession của bạn đã được gửi thành công! Cảm ơn bạn đã chia sẻ ❤️',
        ],
        cancelReplies: [
          'Confession của bạn đã được hủy. Nếu muốn chia sẻ lại, bạn có thể gửi confession mới nhé! ❤️',
        ],
      },
    ];
  }

  list(): FormDef[] {
    return this.cfg.json<FormDef[]>('forms', []);
  }

  find(command: string) {
    return this.list().find(
      (f) => f.name === command || f.aliases.includes(command),
    );
  }

  private save(forms: FormDef[], by: string) {
    return this.cfg.setJson('forms', forms, by);
  }

  // ---------- user side ----------

  async open(def: FormDef, message: ChannelMessage, args: string[]) {
    const channel = await this.client.channels.fetch(message.channel_id);
    if (!def.channel) {
      return channel.sendEphemeral(
        message.sender_id,
        {
          t: `⚠️ Form ${def.name} chưa có kênh nhận. Nhờ admin: *ncc8 form edit ${def.name}`,
        },
        message.id,
      );
    }
    const prefill = this.prefill(def, args);
    const b = new InteractiveBuilder(def.title).setDescription(def.description);
    for (const f of def.fields) {
      b.addInputField(
        `${this.IN}${f.id}`,
        f.label + (f.required ? ' *' : ''),
        f.placeholder ?? '',
        {
          defaultValue: prefill[f.id] ?? '',
          textarea: !!f.textarea,
        },
      );
    }
    const t = this.ncc8.mintFormToken(message.sender_id);
    const buttons = new ButtonBuilder()
      .addButton(
        `${t}f_send_${def.name}_${message.id}`,
        'Gửi',
        EButtonMessageStyle.SUCCESS,
      )
      .addButton(
        `${t}f_cancel_${def.name}_${message.id}`,
        'Huỷ',
        EButtonMessageStyle.SECONDARY,
      )
      .build();
    this.logger.log(
      `[form] open ${def.name} cmdMsg=${message.id} user=${message.sender_id}`,
    );
    return channel.sendEphemeral(
      message.sender_id,
      { embed: [b.build()], components: [{ components: buttons }] },
      message.id,
    );
  }

  // `*ncc8 req Tên bài https://link` -> URL goes to the first link field, the rest to the first text field.
  private prefill(def: FormDef, args: string[]): Record<string, string> {
    const url = args.find((a) => /^https?:\/\//i.test(a));
    const text = args
      .filter((a) => a !== url)
      .join(' ')
      .trim();
    const out: Record<string, string> = {};
    const linkField = def.fields.find((f) => f.link);
    const textField = def.fields.find((f) => !f.link);
    if (url && linkField) out[linkField.id] = url;
    if (text && textField) out[textField.id] = text;
    return out;
  }

  // Payload already passed Ncc8Service.verifyClick, so user_id is the form owner.
  async handleClick(p: MessageButtonClicked) {
    const [, action, name, cmdMsgId] =
      /^f_(send|cancel)_([a-z0-9-]+)_(\d+)$/.exec(p.button_id) ?? [];
    const def = this.list().find((f) => f.name === name);
    if (!def) return;
    const channel = await this.client.channels.fetch(p.channel_id);
    const cmd = await channel.messages.fetch(cmdMsgId).catch(() => null);

    if (action === 'cancel') {
      await channel.deleteEphemeral(p.user_id, p.message_id);
      const reply = pick(def.cancelReplies);
      if (reply) await cmd?.reply({ t: reply });
      return;
    }

    // Switched off after the form was opened: keep the form so the typed content is not lost.
    const off = this.cfg.offNotice(def.name);
    if (off) {
      return cmd
        ? cmd.reply({ t: off })
        : channel.sendEphemeral(p.user_id, { t: off }, cmdMsgId);
    }

    const values = await this.readValues(p, def, cmd?.content?.t);
    const missing = def.fields
      .filter((f) => f.required && !values[f.id])
      .map((f) => f.label);
    const badLink = def.fields.find(
      (f) => f.link && values[f.id] && !/^https?:\/\/\S+$/i.test(values[f.id]),
    );
    const invalid = missing.length
      ? `Còn thiếu: ${missing.join(', ')}`
      : badLink
        ? `${badLink.label} phải bắt đầu bằng http:// hoặc https://`
        : '';
    if (invalid) {
      return channel.sendEphemeral(p.user_id, { t: `⚠️ ${invalid}` }, cmdMsgId);
    }

    const post = this.render(
      def,
      values,
      def.anonymous ? undefined : cmd?.username,
    );
    await channel.deleteEphemeral(p.user_id, p.message_id);
    try {
      await this.ncc8.sendTo(def.channel, post.content, { topic: def.topic });
      this.logger.log(
        `[form] sent ${def.name} cmdMsg=${cmdMsgId} user=${p.user_id}`,
      );
    } catch (error) {
      this.ncc8.ncc8Log(error, `Error sending form ${def.name}:`, post.t);
      return channel.sendEphemeral(
        p.user_id,
        {
          t: '⚠️ Chưa gửi được lên kênh, admin đã nhận nội dung và sẽ chuyển giúp bạn.',
        },
        cmdMsgId,
      );
    }
    const reply = pick(def.replies);
    if (reply) await cmd?.reply({ t: reply });
  }

  // Prefilled fields the user did not touch may be missing from extra_data: fall back to the command args.
  private async readValues(
    p: MessageButtonClicked,
    def: FormDef,
    cmdText?: string,
  ) {
    let raw: Record<string, unknown> = {};
    try {
      raw = JSON.parse(p.extra_data || '{}') ?? {};
    } catch {
      raw = {};
    }
    const [, args] = extractMessage(cmdText ?? '');
    const prefill = this.prefill(def, ((args as string[]) ?? []).slice(1));
    const values: Record<string, string> = {};
    for (const f of def.fields) {
      const v = raw[`${this.IN}${f.id}`];
      values[f.id] =
        (typeof v === 'string' ? v.trim() : '') || prefill[f.id] || '';
    }
    return values;
  }

  // Embed for the channel; `t` is the plain-text copy DM'd to admin when sending fails.
  render(def: FormDef, values: Record<string, string>, author?: string) {
    const b = new InteractiveBuilder(def.postTitle);
    for (const f of def.fields)
      if (values[f.id]) b.addField(f.label, values[f.id]);
    if (author) b.setAuthor(author);
    const link = def.fields
      .map((f) => (f.link ? values[f.id] : ''))
      .find(Boolean);
    const yt = link && YT_RE.exec(link)?.[1];
    if (yt) b.setThumbnail(`https://img.youtube.com/vi/${yt}/hqdefault.jpg`);
    const embed = b.build();
    embed.color = def.color || '#3498DB';
    if (link) embed.url = link;
    embed.footer = { text: `NCC8 · *ncc8 ${def.name}` };
    const t = [
      def.postTitle,
      ...def.fields.map((f) => values[f.id] && `${f.label}: ${values[f.id]}`),
    ]
      .filter(Boolean)
      .join('\n');
    // A lk_yt-marked link makes Mezon show its inline YouTube player above the embed.
    const ytUrl = yt && `https://www.youtube.com/watch?v=${yt}`;
    const content: ChannelMessageContent = ytUrl
      ? {
          t: ytUrl,
          mk: [{ type: EMarkdownType.LINKYOUTUBE, s: 0, e: ytUrl.length }],
          embed: [embed],
        }
      : { embed: [embed] };
    return { content, t };
  }

  // ---------- admin: *ncc8 form ----------

  listText() {
    const forms = this.list();
    if (!forms.length) return 'Chưa có form nào. Tạo: *ncc8 form add';
    return forms
      .map(
        (f) =>
          `*ncc8 ${f.name}${f.aliases.length ? ` (${f.aliases.join(', ')})` : ''} · ${f.title}\n` +
          `  → kênh ${f.channel || '(chưa set)'}${f.topic ? ` / topic ${f.topic}` : ''} · ` +
          `${f.fields.length} ô · ${f.anonymous ? 'ẩn danh' : 'hiện tên'} · ${f.replies.length} câu trả lời`,
      )
      .join('\n');
  }

  async remove(name: string, by: string) {
    const forms = this.list();
    if (!forms.some((f) => f.name === name)) return `Không có form ${name}.`;
    await this.save(
      forms.filter((f) => f.name !== name),
      by,
    );
    if (this.cfg.offNotice(name))
      await this.cfg.setDisabled(name, undefined, by);
    return `🗑️ Đã xoá form ${name}.`;
  }

  // Field spec, one per line: `id | Nhãn | gợi ý | cờ` with cờ = required, textarea, link.
  private fieldsToSpec(fields: FormField[]) {
    return fields
      .map((f) => {
        const flags = [
          f.required && 'required',
          f.textarea && 'textarea',
          f.link && 'link',
        ].filter(Boolean);
        return [f.id, f.label, f.placeholder ?? '', flags.join(',')].join(
          ' | ',
        );
      })
      .join('\n');
  }

  private specToFields(spec: string): { fields: FormField[]; error?: string } {
    const fields: FormField[] = [];
    for (const line of spec
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)) {
      const [id, label, placeholder, flags = ''] = line
        .split('|')
        .map((x) => x.trim());
      if (!/^[a-z0-9_]+$/.test(id ?? '') || !label) {
        return {
          fields,
          error: `Ô "${line}" sai dạng (cần "id | Nhãn | gợi ý | cờ", id chữ thường/số/_)`,
        };
      }
      if (fields.some((f) => f.id === id))
        return { fields, error: `Trùng id ô: ${id}` };
      const has = (k: string) =>
        flags
          .split(',')
          .map((x) => x.trim())
          .includes(k);
      fields.push({
        id,
        label,
        placeholder: placeholder || undefined,
        required: has('required') || undefined,
        textarea: has('textarea') || undefined,
        link: has('link') || undefined,
      });
    }
    return fields.length
      ? { fields }
      : { fields, error: 'Form cần ít nhất 1 ô' };
  }

  async openEditor(message: ChannelMessage, name?: string) {
    const channel = await this.client.channels.fetch(message.channel_id);
    const def = name ? this.list().find((f) => f.name === name) : undefined;
    if (name && !def) {
      return channel.sendEphemeral(
        message.sender_id,
        { t: `Không có form ${name}.` },
        message.id,
      );
    }
    const v: Record<string, string> = {
      name: def?.name ?? '',
      aliases: def?.aliases.join(', ') ?? '',
      title: def?.title ?? '',
      description: def?.description ?? '',
      fields: def
        ? this.fieldsToSpec(def.fields)
        : 'content | Nội dung | Nhập tại đây... | required,textarea',
      channel: def?.channel ?? '',
      topic: def?.topic ?? '',
      postTitle: def?.postTitle ?? '',
      anonymous: def ? (def.anonymous ? 'có' : 'không') : 'có',
      color: def?.color ?? '#3498DB',
    };
    const rows: [keyof typeof v, string, string, boolean?][] = [
      ['name', 'Tên lệnh', 'chữ thường, số, -; gõ *ncc8 <tên> để mở'],
      ['aliases', 'Tên khác', 'cách nhau dấu phẩy, có thể trống'],
      ['title', 'Tiêu đề form', ''],
      ['description', 'Mô tả form', '', true],
      [
        'fields',
        'Các ô',
        'mỗi dòng: id | Nhãn | gợi ý | cờ (required,textarea,link)',
        true,
      ],
      ['channel', 'Kênh nhận (ID)', 'bot phải là member'],
      ['topic', 'Topic nhận (ID)', 'trống = đăng thẳng vào kênh'],
      ['postTitle', 'Tiêu đề tin đăng', ''],
      ['anonymous', 'Ẩn danh?', 'có / không'],
      ['color', 'Màu viền', '#RRGGBB'],
    ];
    const b = new InteractiveBuilder(
      def ? `Sửa form ${def.name}` : 'Tạo form mới',
    ).setDescription(
      `Câu trả lời sau khi gửi: *ncc8 text ${def?.name ?? '<tên>'}.replies`,
    );
    for (const [k, label, hint, textarea] of rows) {
      b.addInputField(`${this.ED}${k}`, label, hint, {
        defaultValue: v[k],
        textarea: !!textarea,
      });
    }
    const t = this.ncc8.mintFormToken(message.sender_id);
    const target = def?.name ?? 'NEW';
    const buttons = new ButtonBuilder()
      .addButton(
        `${t}fe_save_${target}_${message.id}`,
        'Save',
        EButtonMessageStyle.SUCCESS,
      )
      .addButton(
        `${t}fe_cancel_${target}_${message.id}`,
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

  async handleEditorClick(p: MessageButtonClicked) {
    if (!this.cfg.isAdmin(p.user_id)) return;
    const [, action, target, cmdMsgId] =
      /^fe_(save|cancel)_([A-Za-z0-9-]+)_(\d+)$/.exec(p.button_id) ?? [];
    const channel = await this.client.channels.fetch(p.channel_id);
    if (action === 'cancel')
      return channel.deleteEphemeral(p.user_id, p.message_id);

    const forms = this.list();
    const old = forms.find((f) => f.name === target);
    let raw: Record<string, unknown> = {};
    try {
      raw = JSON.parse(p.extra_data || '{}') ?? {};
    } catch {
      raw = {};
    }
    // Untouched inputs may be absent from extra_data: keep the old value.
    const get = (k: string, fallback: string) => {
      const v = raw[`${this.ED}${k}`];
      return typeof v === 'string' && v.trim() ? v.trim() : fallback;
    };
    const name = get('name', old?.name ?? '').toLowerCase();
    const aliases = get('aliases', old?.aliases.join(', ') ?? '')
      .split(/[,\s]+/)
      .map((a) => a.toLowerCase())
      .filter(Boolean);
    const spec = this.specToFields(
      get('fields', old ? this.fieldsToSpec(old.fields) : ''),
    );
    const channelId = get('channel', old?.channel ?? '');
    const topic = get('topic', old?.topic ?? '');
    const others = forms.filter((f) => f !== old);
    const taken = new Set([
      ...RESERVED,
      ...others.flatMap((f) => [f.name, ...f.aliases]),
    ]);

    const error = !NAME_RE.test(name)
      ? 'Tên lệnh chỉ gồm chữ thường, số, dấu -'
      : [name, ...aliases].find((n) => taken.has(n))
        ? `Tên "${[name, ...aliases].find((n) => taken.has(n))}" đã được dùng`
        : aliases.some((a) => !NAME_RE.test(a))
          ? 'Tên khác chỉ gồm chữ thường, số, dấu -'
          : spec.error
            ? spec.error
            : !channelId || !(await this.ncc8.canFetchChannel(channelId))
              ? `Bot không truy cập được kênh ${channelId || '(trống)'}`
              : topic && !/^\d+$/.test(topic)
                ? 'Topic phải là ID (số) hoặc để trống'
                : '';
    if (error)
      return channel.sendEphemeral(
        p.user_id,
        { t: `❌ ${error}. Form chưa lưu, sửa rồi bấm Save lại.` },
        cmdMsgId,
      );

    const def: FormDef = {
      name,
      aliases,
      title: get('title', old?.title ?? name),
      description: get('description', old?.description ?? ''),
      fields: spec.fields,
      channel: channelId,
      topic,
      postTitle: get('postTitle', old?.postTitle ?? name),
      anonymous: yes(
        get('anonymous', old ? (old.anonymous ? 'có' : 'không') : 'có'),
      ),
      color: get('color', old?.color ?? '#3498DB'),
      replies: old?.replies ?? ['Đã gửi ✅'],
      cancelReplies: old?.cancelReplies ?? [],
    };
    const by =
      (await this.client.users.fetch(p.user_id).catch(() => null))?.username ||
      p.user_id;
    await this.save(
      old ? forms.map((f) => (f === old ? def : f)) : [...forms, def],
      by,
    );
    const offReason = old && this.cfg.disabled()[old.name];
    if (offReason && old.name !== name) {
      await this.cfg.setDisabled(name, offReason, by);
      await this.cfg.setDisabled(old.name, undefined, by);
    }
    this.logger.log(`[form] ${old ? 'edit' : 'add'} ${name} by=${p.user_id}`);
    await channel.deleteEphemeral(p.user_id, p.message_id);
    const cmd = await channel.messages.fetch(cmdMsgId).catch(() => null);
    await cmd?.reply({ t: `✅ Đã lưu form ${name}. Thử: *ncc8 ${name}` });
  }

  // ---------- admin: *ncc8 text ----------

  // Editable string lists: couple_lines, <form>.replies, <form>.cancel.
  private listNames() {
    return [
      'couple_lines',
      ...this.list().flatMap((f) => [`${f.name}.replies`, `${f.name}.cancel`]),
    ];
  }

  private getList(name: string): string[] | undefined {
    if (name === 'couple_lines')
      return this.cfg.json<string[]>('couple_lines', []);
    const [form, kind] = name.split('.');
    const def = this.list().find((f) => f.name === form);
    if (!def) return undefined;
    return kind === 'replies'
      ? def.replies
      : kind === 'cancel'
        ? def.cancelReplies
        : undefined;
  }

  private async setList(name: string, lines: string[], by: string) {
    if (name === 'couple_lines')
      return this.cfg.setJson('couple_lines', lines, by);
    const [form, kind] = name.split('.');
    const forms = this.list().map((f) =>
      f.name !== form
        ? f
        : kind === 'replies'
          ? { ...f, replies: lines }
          : { ...f, cancelReplies: lines },
    );
    return this.save(forms, by);
  }

  // `*ncc8 text [list] [page | add <câu> | del <số>]`
  async text(args: string[], by: string): Promise<string> {
    const [name, action, ...rest] = args;
    if (!name) {
      return (
        this.listNames()
          .map((n) => `${n} (${this.getList(n)?.length ?? 0} câu)`)
          .join('\n') +
        '\n\n*ncc8 text <tên>            xem\n*ncc8 text <tên> add <câu>  thêm\n*ncc8 text <tên> del <số>   xoá' +
        '\ncouple_lines dùng {a} {b} = tên chồng, vợ'
      );
    }
    const lines = this.getList(name);
    if (!lines)
      return `Không có danh sách ${name}. Gõ *ncc8 text để xem các tên.`;

    if (action === 'add') {
      const line = rest.join(' ').trim();
      if (!line) return 'Thiếu nội dung câu.';
      await this.setList(name, [...lines, line], by);
      return `✅ Đã thêm vào ${name} (#${lines.length + 1}).`;
    }
    if (action === 'del') {
      const n = Number(rest[0]);
      if (!Number.isInteger(n) || n < 1 || n > lines.length)
        return `Số phải từ 1 tới ${lines.length}.`;
      await this.setList(
        name,
        lines.filter((_, i) => i !== n - 1),
        by,
      );
      return `🗑️ Đã xoá #${n} khỏi ${name}: ${lines[n - 1]}`;
    }

    // Paged view: Mezon drops messages over ~4KB.
    const page = Math.max(1, Number(action) || 1);
    const PER = 25;
    const pages = Math.max(1, Math.ceil(lines.length / PER));
    const body = lines
      .slice((page - 1) * PER, page * PER)
      .map((l, i) => `${(page - 1) * PER + i + 1}. ${l}`)
      .join('\n');
    return (
      `${name} · trang ${page}/${pages} · ${lines.length} câu\n${body || '(trống)'}` +
      (page < pages ? `\n… xem tiếp: *ncc8 text ${name} ${page + 1}` : '')
    );
  }
}
