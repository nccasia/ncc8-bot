import { Injectable, Logger } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { MezonClientService } from './mezon-client.service';
import {
  ApiMessageMention,
  ChannelMessage,
  ChannelMessageContent,
  EButtonMessageStyle,
  EMarkdownType,
  InteractiveBuilder,
  MezonClient,
  ButtonBuilder,
} from 'mezon-sdk';
import { MessageButtonClicked } from 'mezon-sdk/dist/cjs/rtapi/realtime';
import { GoogleSheetsService } from './google-sheets.service';
import {
  CONFIG_GROUPS,
  ConfigGroup,
  RESOURCES,
  Resource,
  ResourceConfigService,
  ResourceKey,
  describeCron,
  isValidCron,
} from './resource-config.service';
import * as dayjs from 'dayjs';
import * as customParseFormat from 'dayjs/plugin/customParseFormat.js';
import { extractMessage } from '@app/utils/message';

dayjs.extend(customParseFormat);

export const pick = (list: string[]) =>
  list[Math.floor(Math.random() * list.length)] ?? '';

export type ChiRole = { keyword: string; rate: number; label: string };

// "Biên tập = 450 = MC + Kịch bản; Kỹ thuật = 300 = Kỹ thuật"; bad = segments that did not parse.
export function parseChiRoles(value: string) {
  const parts = value
    .split(/[;\n]/)
    .map((r) => r.trim())
    .filter(Boolean);
  const roles: ChiRole[] = [];
  const bad: string[] = [];
  for (const part of parts) {
    const [keyword, rate, label] = part.split('=').map((x) => x.trim());
    if (keyword && /^\d+$/.test(rate ?? '') && label) {
      roles.push({ keyword, rate: Number(rate), label });
    } else bad.push(part);
  }
  return { roles, bad };
}

const CONFIG_FORM_KEYS = (Object.keys(RESOURCES) as ResourceKey[]).filter(
  (k) => (RESOURCES[k] as Resource).group,
);

@Injectable()
export class Ncc8Service {
  private readonly logger = new Logger(Ncc8Service.name);
  private client: MezonClient;

  // Config form (admin)
  private readonly CONFIG_SAVE_BUTTON_ID = 'ncc8_cfg_save';
  private readonly CONFIG_CANCEL_BUTTON_ID = 'ncc8_cfg_cancel';
  private readonly CONFIG_INPUT_PREFIX = 'ncc8_cfg_input_';
  private readonly CONFIG_MENU_BUTTON_ID = 'ncc8_cfg_menu';

  // Req chi form (admin)
  private readonly CHI_CREATE_BUTTON_ID = 'ncc8_chi_create';
  private readonly CHI_CANCEL_BUTTON_ID = 'ncc8_chi_cancel';
  private readonly CHI_MONTH_INPUT_ID = 'ncc8_chi_month_input';

  constructor(
    private clientService: MezonClientService,
    private readonly sheetsService: GoogleSheetsService,
    private readonly cfg: ResourceConfigService,
  ) {
    this.client = clientService.getClient();
  }

  ncc8Log(
    error: unknown,
    customMsg: string = 'NCC8 service error:',
    pending?: string,
  ) {
    console.error(customMsg, error);
    this.logger.error(customMsg, error);
    const e = error as { error?: { code?: number; message?: string } };
    const details =
      error instanceof Error
        ? error.message
        : e?.error?.message
          ? `${e.error.code} ${e.error.message}`
          : JSON.stringify(error);
    this.clientService
      .sendMessageToUser({
        userId: this.cfg.get('error_dm_user_id'),
        textContent:
          `⚠️ ${customMsg.replace(/:$/, '')}\n` +
          `Lỗi: ${details}\n` +
          `Lúc: ${dayjs().format('HH:mm DD/MM/YYYY')}` +
          (pending ? `\n\nNội dung chưa gửi được:\n${pending}` : ''),
      })
      // An unhandled rejection here used to crash the bot (e.g. DM while offline).
      .catch((e) => this.logger.error(`[log] error DM failed: ${e}`));
  }

  // Send to a channel id; joins and retries once on "Must join channel before sending messages".
  // The SDK has this retry, but it checks error.message while the server nests it in error.error.message.
  // ponytail: reaches into SDK internals (socketManager); drop when the SDK matches the nested error.
  async sendTo(
    channelId: string,
    content: ChannelMessageContent,
    opts: {
      mentions?: ApiMessageMention[];
      here?: boolean;
      topic?: string;
    } = {},
  ) {
    const channel = await this.client.channels.fetch(channelId);
    const send = () =>
      channel.send(
        content,
        opts.mentions ?? [],
        [],
        !!opts.here,
        false,
        opts.topic || undefined,
      );
    try {
      return await send();
    } catch (error) {
      const msg =
        (error as { error?: { message?: string } })?.error?.message ?? '';
      if (!msg.includes('Must join channel')) throw error;
      const socket = (
        this.client as unknown as {
          socketManager: {
            getSocket(): {
              joinChat(
                c: string,
                ch: string,
                t: number,
                pub: boolean,
              ): Promise<unknown>;
            };
          };
        }
      ).socketManager.getSocket();
      await socket.joinChat(
        channel.clan.id,
        channel.id,
        channel.channel_type,
        !channel.is_private,
      );
      this.logger.log(`[send] joined channel ${channel.id}, retrying`);
      return send();
    }
  }

  // Reply visible only to the sender of `message`.
  async ephemeral(message: ChannelMessage, t: string) {
    const channel = await this.client.channels.fetch(message.channel_id);
    await channel.sendEphemeral(
      message.sender_id,
      { t, mk: [{ type: EMarkdownType.PRE, s: 0, e: t.length }] },
      message.id,
    );
  }

  async canFetchChannel(channelId: string) {
    try {
      return !!(await this.client.channels.fetch(channelId));
    } catch {
      return false;
    }
  }

  private tabName(year: number) {
    return this.cfg.get('sheet_name').replace('{year}', String(year));
  }

  private async readTab(tab: string) {
    const spreadsheetId = this.cfg.get('sheet_id');
    const range = (r: string) => `'${tab.replace(/'/g, "''")}'!${r}`;
    const titleData = await this.sheetsService.readSheet(
      spreadsheetId,
      range(this.cfg.get('sheet_header_range')),
    );
    const titles: string[] = titleData?.[0];
    if (!titles?.length) {
      throw new Error(`Tab ${tab}: vùng tiêu đề (sheet_header_range) trống`);
    }
    const rows: string[][] =
      (await this.sheetsService.readSheet(
        spreadsheetId,
        range(this.cfg.get('sheet_data_range')),
      )) ?? [];
    const dateOf = (row: string[]) => dayjs(row[0], 'D/M/YYYY', true);
    return { titles, rows, dateOf };
  }

  private coupleIn(row: string[]): [string, string] | undefined {
    const names = new Set(row.map((v) => v?.trim()));
    return this.cfg
      .get('couples')
      .split(/[;\n]/)
      .map((pair) => pair.split('+').map((s) => s.trim()))
      .find(
        (pair): pair is [string, string] =>
          pair.length === 2 && pair.every((n) => n && names.has(n)),
      );
  }

  async buildWorkSchedule(): Promise<string> {
    const today = dayjs();
    const tabs = [
      ...new Set([this.tabName(today.year()), this.tabName(today.year() + 1)]),
    ];

    for (const tab of tabs) {
      const { titles, rows, dateOf } = await this.readTab(tab);
      const nextWork = rows.find((row) => {
        const date = dateOf(row);
        return date.isValid() && date.isAfter(today, 'day');
      });
      if (!nextWork) continue;

      const couple = this.coupleIn(nextWork);
      const messages = titles.map((title, index) => {
        const value = nextWork[index]?.trim();
        const shown = value && couple?.includes(value) ? `${value} 💕` : value;
        return `- ${title}: ${shown || 'Không có'}`;
      });
      const lines = [this.cfg.get('schedule_title'), ...messages];
      if (couple) {
        const line = pick(this.cfg.json<string[]>('couple_lines', []));
        if (line)
          lines.push(
            '',
            line.replace('{a}', couple[0]).replace('{b}', couple[1]),
          );
      }
      return lines.join('\n');
    }

    throw new Error(
      `Không có dòng nào có ngày (D/M/YYYY) sau hôm nay trong tab ${tabs.join(', ')}`,
    );
  }

  async buildPaymentRequest(
    month: dayjs.Dayjs,
  ): Promise<{ text: string; warnings: string[] }> {
    const tab = this.tabName(month.year());
    const { titles, rows, dateOf } = await this.readTab(tab);
    const all = parseChiRoles(this.cfg.get('chi_roles')).roles;
    const roles = all
      .map((r) => ({
        ...r,
        cols: titles.flatMap((t, i) =>
          (t ?? '').toLowerCase().includes(r.keyword.toLowerCase()) ? [i] : [],
        ),
      }))
      .filter((r) => r.cols.length);
    if (!roles.length) {
      throw new Error(
        `Tab ${tab}: không thấy cột nào khớp chi_roles (${all.map((r) => r.keyword).join(', ')})`,
      );
    }

    const monthRows = rows.filter((row) => dateOf(row).isSame(month, 'month'));
    if (!monthRows.length) {
      throw new Error(
        `Tab ${tab}: không có số nào trong tháng ${month.format('M/YYYY')}`,
      );
    }
    const counts = new Map<string, number[]>();
    for (const row of monthRows) {
      roles.forEach((r, ri) =>
        r.cols.forEach((i) => {
          const name = row[i]?.trim();
          if (!name) return;
          const c = counts.get(name) ?? roles.map(() => 0);
          c[ri]++;
          counts.set(name, c);
        }),
      );
    }

    const fullNames = new Map(
      this.cfg
        .get('member_full_names')
        .split(/[;\n]/)
        .map((pair) => pair.split('=').map((s) => s.trim()))
        .filter(([short, full]) => short && full) as [string, string][],
    );
    const names = [
      ...[...fullNames.keys()].filter((n) => counts.has(n)),
      ...[...counts.keys()].filter((n) => !fullNames.has(n)),
    ];

    const lines = names.map((name, i) => {
      const detail = roles
        .map((r, ri) => ({ r, n: counts.get(name)[ri] }))
        .filter((x) => x.n)
        .map(
          (x, k) =>
            `(${x.n * x.r.rate}k/ ${x.n} số)${k ? ' ' : ' - '}${x.r.label}`,
        )
        .join(' + ');
      return `${i + 1}. ${fullNames.get(name) ?? name} ${detail}`;
    });

    const missing = names.filter((n) => !fullNames.has(n));
    return {
      text: [
        this.cfg.get('chi_intro').replace('{month}', month.format('M/YYYY')),
        ...lines,
      ].join('\n'),
      warnings: missing.length
        ? [
            `⚠️ Chưa có tên đầy đủ: ${missing.join(', ')}. ` +
              `Thêm vào ô member_full_names trong *ncc8 config (hoặc xoá dòng nếu không nhận hỗ trợ).`,
          ]
        : [],
    };
  }

  private readonly SCHEDULE_MENTIONS: ApiMessageMention[] = [
    { username: 'here' },
  ];

  async sendWorkSchedule() {
    try {
      const content: ChannelMessageContent = {
        t: await this.buildWorkSchedule(),
      };
      const channelId = this.cfg.get('ncc8_channel_id');
      const msg = await this.sendTo(channelId, content, {
        mentions: this.SCHEDULE_MENTIONS,
        here: true,
      });
      await this.cfg.set(
        'schedule_message_id',
        `${channelId}/${msg.id}`,
        'bot',
      );
      await this.cfg.set('schedule_sent_at', String(Date.now()), 'bot');
      return msg;
    } catch (error) {
      this.ncc8Log(error, 'Error sending work schedule:');
    }
  }

  private async lastScheduleMessage() {
    const ref = this.cfg.get('schedule_message_id');
    if (!ref) {
      throw new Error(
        'Chưa có tin lịch nào để sửa/xoá. Gõ *ncc8 schedule trong kênh NCC8 để đăng.',
      );
    }
    const [channelId, messageId] = ref.split('/');
    const channel = await this.client.channels.fetch(channelId);
    return channel.messages.fetch(messageId);
  }

  async syncWorkSchedule() {
    const msg = await this.lastScheduleMessage();
    const t =
      (await this.buildWorkSchedule()) +
      `\n🔄 Cập nhật lúc ${dayjs().format('HH:mm DD/MM')}`;
    await msg.update({ t }, this.SCHEDULE_MENTIONS);
  }

  async deleteWorkSchedule() {
    const msg = await this.lastScheduleMessage();
    await msg.delete();
    await this.cfg.reset('schedule_message_id');
  }

  private readonly formTokens = new Map<string, string>();
  mintFormToken(userId: string) {
    const t = randomBytes(6).toString('hex');
    this.formTokens.set(t, userId);
    return `${t}.`;
  }

  // Button id prefix -> handler, used by the button listener.
  routes(): [string, (p: MessageButtonClicked) => Promise<unknown>][] {
    return [
      [this.CONFIG_SAVE_BUTTON_ID, (p) => this.handleConfigFormSubmit(p)],
      [this.CONFIG_CANCEL_BUTTON_ID, (p) => this.closeForm(p)],
      [this.CONFIG_MENU_BUTTON_ID, (p) => this.handleConfigMenu(p)],
      [this.CHI_CREATE_BUTTON_ID, (p) => this.handleChiFormSubmit(p)],
      [this.CHI_CANCEL_BUTTON_ID, (p) => this.closeForm(p)],
    ];
  }

  // Every form mints a token, so a click without one is forged or from a pre-restart form.
  verifyClick(payload: MessageButtonClicked): MessageButtonClicked | null {
    const m = /^([0-9a-f]{12})\.(.+)$/.exec(payload.button_id);
    if (m) {
      const owner = this.formTokens.get(m[1]);
      if (!owner || owner !== payload.user_id) {
        this.logger.warn(
          `[form] token rejected button=${payload.button_id} user=${payload.user_id} owner=${owner}`,
        );
        return null;
      }
      return { ...payload, button_id: m[2], user_id: owner };
    }
    this.logger.warn(
      `[form] button without token button=${payload.button_id} user=${payload.user_id}`,
    );
    return null;
  }

  async closeForm(payload: MessageButtonClicked) {
    const channel = await this.client.channels.fetch(payload.channel_id);
    await channel.deleteEphemeral(payload.user_id, payload.message_id);
    return channel;
  }

  private async commandArgs(payload: MessageButtonClicked): Promise<string[]> {
    try {
      const channel = await this.client.channels.fetch(payload.channel_id);
      const msg = await channel.messages.fetch(
        payload.button_id.split('_').pop(),
      );
      const [, args] = extractMessage(msg.content?.t ?? '');
      return (args as string[]).slice(1);
    } catch {
      return [];
    }
  }

  private formValues(payload: MessageButtonClicked): Record<string, unknown> {
    try {
      const parsed = JSON.parse(payload.extra_data || '{}');
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  private parseConfigArgs(
    args: string[],
  ): Partial<Record<ResourceKey, string>> {
    const [key, ...rest] = args[0] === 'set' ? args.slice(1) : args;
    return key && this.cfg.isKey(key) && rest.length
      ? { [key]: rest.join(' ') }
      : {};
  }

  async openConfigForm(message: ChannelMessage, args: string[] = []) {
    try {
      const channel = await this.client.channels.fetch(message.channel_id);
      const prefill = this.parseConfigArgs(args);
      const prefillKey = Object.keys(prefill)[0] as ResourceKey | undefined;
      const group: ConfigGroup | undefined = prefillKey
        ? (RESOURCES[prefillKey] as Resource).group
        : (Object.keys(CONFIG_GROUPS) as ConfigGroup[]).find(
            (g) => g === args[0],
          );

      const t = this.mintFormToken(message.sender_id);
      if (!group) {
        const menu = new ButtonBuilder();
        for (const [g, label] of Object.entries(CONFIG_GROUPS)) {
          menu.addButton(
            `${t}${this.CONFIG_MENU_BUTTON_ID}_${g}_${message.id}`,
            label,
            EButtonMessageStyle.PRIMARY,
          );
        }
        menu.addButton(
          t + this.CONFIG_CANCEL_BUTTON_ID + '_' + message.id,
          'Cancel',
          EButtonMessageStyle.DANGER,
        );
        return await channel.sendEphemeral(
          message.sender_id,
          {
            embed: [
              new InteractiveBuilder('NCC8 Config')
                .setDescription('Chọn nhóm tài nguyên cần xem / sửa:')
                .build(),
            ],
            components: [{ components: menu.build() }],
          },
          message.id,
        );
      }

      const builder = new InteractiveBuilder(
        `NCC8 Config · ${CONFIG_GROUPS[group]}`,
      ).setDescription(
        'Sửa ô cần đổi rồi bấm Save. Ô không sửa = giữ nguyên.\n' +
          'Về mặc định: *ncc8 config reset <key>',
      );
      for (const key of CONFIG_FORM_KEYS.filter(
        (k) => (RESOURCES[k] as Resource).group === group,
      )) {
        const o = this.cfg.getOverride(key);
        builder.addInputField(
          this.CONFIG_INPUT_PREFIX + key,
          key,
          RESOURCES[key].desc,
          {
            defaultValue: prefill[key] ?? this.cfg.get(key),
            textarea: (RESOURCES[key] as Resource).textarea ?? false,
          },
          `${RESOURCES[key].desc} · ${o ? `đã đổi bởi ${o.updated_by}` : 'mặc định'}` +
            (key.endsWith('_cron')
              ? `\nHiện tại: ${describeCron(this.cfg.get(key))}`
              : ''),
        );
      }
      const components = new ButtonBuilder()
        .addButton(
          t + this.CONFIG_SAVE_BUTTON_ID + '_' + message.id,
          'Save',
          EButtonMessageStyle.SUCCESS,
        )
        .addButton(
          t + this.CONFIG_CANCEL_BUTTON_ID + '_' + message.id,
          'Cancel',
          EButtonMessageStyle.DANGER,
        )
        .build();

      return await channel.sendEphemeral(
        message.sender_id,
        { embed: [builder.build()], components: [{ components }] },
        message.id,
      );
    } catch (error) {
      this.ncc8Log(error, 'Error opening config form:');
      throw error;
    }
  }

  async handleConfigMenu(payload: MessageButtonClicked) {
    if (!this.cfg.isAdmin(payload.user_id)) return;
    const parts = payload.button_id.split('_'); // ncc8_cfg_menu_<group>_<cmdMsgId>
    const cmdMsgId = parts.pop();
    const group = parts.pop();
    await this.closeForm(payload);
    await this.openConfigForm(
      {
        id: cmdMsgId,
        channel_id: payload.channel_id,
        sender_id: payload.user_id,
      } as ChannelMessage,
      [group],
    );
  }

  async handleConfigFormSubmit(payload: MessageButtonClicked) {
    try {
      if (!this.cfg.isAdmin(payload.user_id)) return;

      const values = this.parseConfigArgs(await this.commandArgs(payload));
      const form = this.formValues(payload);
      for (const key of CONFIG_FORM_KEYS) {
        const v = String(form[this.CONFIG_INPUT_PREFIX + key] ?? '').trim();
        if (v) values[key] = v;
      }

      const user = await this.client.users
        .fetch(payload.user_id)
        .catch(() => null);
      const by = user?.username || payload.user_id;
      const lines: string[] = [];
      let sheetChanged = false;
      for (const [key, raw] of Object.entries(values) as [
        ResourceKey,
        string,
      ][]) {
        const value =
          key === 'sheet_id'
            ? (/\/spreadsheets\/d\/([\w-]+)/.exec(raw)?.[1] ?? raw)
            : raw;
        if (value === this.cfg.get(key)) continue;
        const badRoles = key === 'chi_roles' ? parseChiRoles(value) : null;
        if (badRoles && (badRoles.bad.length || !badRoles.roles.length)) {
          lines.push(
            `❌ ${key}: sai dạng "${badRoles.bad.join('; ') || value}" (cần "từ khoá = số = nhãn"), chưa lưu`,
          );
          continue;
        }
        if (
          key === 'admin_user_ids' &&
          !this.cfg.isRootAdmin(payload.user_id)
        ) {
          lines.push(
            `❌ ${key}: chỉ admin gốc (env ADMIN_USER_IDS) được sửa, chưa lưu`,
          );
          continue;
        }
        if (key === 'admin_user_ids' && !/^[\d,;\s]*$/.test(value)) {
          lines.push(
            `❌ ${key}: chỉ nhập user ID (số), cách nhau dấu phẩy, chưa lưu`,
          );
          continue;
        }
        if (key.endsWith('_cron') && !isValidCron(value)) {
          lines.push(
            `❌ ${key}: cron không hợp lệ (cần 6 phần: giây phút giờ ngày tháng thứ), chưa lưu`,
          );
          continue;
        }
        if (
          key.endsWith('_channel_id') &&
          !(await this.canFetchChannel(value))
        ) {
          lines.push(
            `❌ ${key}: bot không truy cập được channel ${value}, chưa lưu`,
          );
          continue;
        }
        await this.cfg.set(key, value, by);
        this.logger.log(`[config] set ${key}=${value} by=${payload.user_id}`);
        lines.push(
          `✅ ${key} = ${value}` +
            (key.endsWith('_cron') ? `\n   → ${describeCron(value)}` : ''),
        );
        sheetChanged ||= key.startsWith('sheet_');
      }

      const channel = await this.closeForm(payload);
      let t = lines.length ? lines.join('\n') : 'Không có gì thay đổi.';
      if (sheetChanged) t += `\n\n${await this.previewSchedule()}`;
      const userMessage = await channel.messages.fetch(
        payload.button_id.split('_').pop(),
      );
      await userMessage.reply({
        t,
        mk: [{ type: EMarkdownType.PRE, s: 0, e: t.length }],
      });
    } catch (error) {
      this.ncc8Log(error, 'Error handling config form submit:');
    }
  }

  private sheetError(error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    const hint = reason.includes('invalid_grant')
      ? `Service account ${this.sheetsService.clientEmail} không đăng nhập được ` +
        `(bị xoá hoặc key bị thu hồi). Cần tạo key mới và cập nhật GOOGLE_SERVICE_ACCOUNT_JSON trong .env.`
      : `Kiểm tra sheet đã share quyền xem cho ${this.sheetsService.clientEmail}, ` +
        `và sheet_name / range đúng chưa.`;
    return `⚠️ Đọc sheet lỗi: ${reason}\n${hint}`;
  }

  async previewSchedule() {
    try {
      return `🔎 Preview lịch:\n${await this.buildWorkSchedule()}`;
    } catch (error) {
      return this.sheetError(error);
    }
  }

  parseMonth(input?: string) {
    if (!input?.trim()) return dayjs().startOf('month');
    const m = dayjs(input.trim(), ['M/YYYY', 'M-YYYY', 'M'], true);
    return m.isValid() ? m.startOf('month') : null;
  }

  async openChiForm(message: ChannelMessage, args: string[] = []) {
    try {
      const channel = await this.client.channels.fetch(message.channel_id);
      const interactive = new InteractiveBuilder('NCC8 Req chi hỗ trợ')
        .setDescription(
          'Bot đếm số mỗi người làm từng vai trò (chi_roles) trong lịch tháng đó rồi tạo nội dung req chi. ' +
            'Vai trò, đơn giá, tên đầy đủ sửa trong *ncc8 config.',
        )
        .addInputField(this.CHI_MONTH_INPUT_ID, 'Tháng', 'Ví dụ: 10/2026', {
          defaultValue: args[0] ?? dayjs().format('M/YYYY'),
        })
        .build();
      const t = this.mintFormToken(message.sender_id);
      const components = new ButtonBuilder()
        .addButton(
          t + this.CHI_CREATE_BUTTON_ID + '_' + message.id,
          'Tạo',
          EButtonMessageStyle.SUCCESS,
        )
        .addButton(
          t + this.CHI_CANCEL_BUTTON_ID + '_' + message.id,
          'Cancel',
          EButtonMessageStyle.DANGER,
        )
        .build();
      return await channel.sendEphemeral(
        message.sender_id,
        { embed: [interactive], components: [{ components }] },
        message.id,
      );
    } catch (error) {
      this.ncc8Log(error, 'Error opening chi form:');
      throw error;
    }
  }

  async handleChiFormSubmit(payload: MessageButtonClicked) {
    try {
      if (!this.cfg.isAdmin(payload.user_id)) return;

      const input =
        String(
          this.formValues(payload)[this.CHI_MONTH_INPUT_ID] ?? '',
        ).trim() || (await this.commandArgs(payload))[0];
      const month = this.parseMonth(input);
      let t: string;
      let preLength = 0;
      if (!month) {
        t = `⚠️ Tháng "${input}" không hợp lệ. Nhập dạng 10/2026.`;
      } else {
        try {
          const { text, warnings } = await this.buildPaymentRequest(month);
          preLength = text.length;
          t = [text, ...warnings].join('\n\n');
        } catch (error) {
          t = this.sheetError(error);
        }
      }

      const channel = await this.closeForm(payload);
      await channel.sendEphemeral(
        payload.user_id,
        {
          t,
          mk: preLength
            ? [{ type: EMarkdownType.PRE, s: 0, e: preLength }]
            : [],
        },
        payload.button_id.split('_').pop(),
      );
      this.logger.log(`[chi] ${input} by=${payload.user_id}`);
    } catch (error) {
      this.ncc8Log(error, 'Error handling chi form submit:');
    }
  }
}
