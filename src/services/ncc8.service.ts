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
  isValidCron,
} from './resource-config.service';
import * as dayjs from 'dayjs';
import * as customParseFormat from 'dayjs/plugin/customParseFormat.js';
import { getRandomCoupleLine } from '@app/constants/ncc8-couple-lines';
import { extractMessage } from '@app/utils/message';

dayjs.extend(customParseFormat);

const CONFIG_FORM_KEYS = (Object.keys(RESOURCES) as ResourceKey[]).filter(
  (k) => (RESOURCES[k] as Resource).group,
);

@Injectable()
export class Ncc8Service {
  private readonly logger = new Logger(Ncc8Service.name);
  private client: MezonClient;

  // Confession form
  private readonly CONFESSION_SAVE_BUTTON_ID = 'ncc8_confession_save_submit';
  private readonly CONFESSION_CANCEL_BUTTON_ID = 'ncc8_confession_cancel';
  private readonly CONFESSION_INPUT_ID = 'ncc8_confession_content_input';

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
    this.clientService.sendMessageToUser({
      userId: this.cfg.get('error_dm_user_id'),
      textContent:
        `⚠️ ${customMsg.replace(/:$/, '')}\n` +
        `Lỗi: ${details}\n` +
        `Lúc: ${dayjs().format('HH:mm DD/MM/YYYY')}` +
        (pending ? `\n\nNội dung chưa gửi được:\n${pending}` : ''),
    });
  }

  private channel(key: ResourceKey) {
    return this.client.channels.fetch(this.cfg.get(key));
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
      const lines = [`### Lịch làm việc NCC8 tuần này`, ...messages];
      if (couple) lines.push('', getRandomCoupleLine(...couple));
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
    const colsOf = (re: RegExp) =>
      titles.flatMap((t, i) => (re.test(t ?? '') ? [i] : []));
    const btvCols = colsOf(/biên tập/i);
    const ktvCols = colsOf(/kỹ thuật/i);
    if (!btvCols.length && !ktvCols.length) {
      throw new Error(
        `Tab ${tab}: không thấy cột "Biên tập viên" / "Kỹ thuật viên" trong tiêu đề`,
      );
    }

    const counts = new Map<string, { btv: number; ktv: number }>();
    const add = (raw: string | undefined, role: 'btv' | 'ktv') => {
      const name = raw?.trim();
      if (!name) return;
      const c = counts.get(name) ?? { btv: 0, ktv: 0 };
      c[role]++;
      counts.set(name, c);
    };
    const monthRows = rows.filter((row) => dateOf(row).isSame(month, 'month'));
    if (!monthRows.length) {
      throw new Error(
        `Tab ${tab}: không có số nào trong tháng ${month.format('M/YYYY')}`,
      );
    }
    for (const row of monthRows) {
      btvCols.forEach((i) => add(row[i], 'btv'));
      ktvCols.forEach((i) => add(row[i], 'ktv'));
    }

    const fullNames = new Map(
      this.cfg
        .get('member_full_names')
        .split(/[;\n]/)
        .map((pair) => pair.split('=').map((s) => s.trim()))
        .filter(([short, full]) => short && full) as [string, string][],
    );
    const rateBtv = Number(this.cfg.get('rate_btv_k'));
    const rateKtv = Number(this.cfg.get('rate_ktv_k'));
    const names = [
      ...[...fullNames.keys()].filter((n) => counts.has(n)),
      ...[...counts.keys()].filter((n) => !fullNames.has(n)),
    ];

    const lines = names.map((name, i) => {
      const { btv, ktv } = counts.get(name);
      const btvPart = btv
        ? `(${btv * rateBtv}k/ ${btv} số) - MC + Kịch bản`
        : '';
      const ktvPart = ktv
        ? `(${ktv * rateKtv}k/ ${ktv} số)${btv ? ' ' : ' - '}Kỹ thuật`
        : '';
      const detail = [btvPart, ktvPart].filter(Boolean).join(' + ');
      return `${i + 1}. ${fullNames.get(name) ?? name} ${detail}`;
    });

    const missing = names.filter((n) => !fullNames.has(n));
    return {
      text: [
        `Em gửi lại danh sách những thành viên NCC8 nhận hỗ trợ tháng ${month.format('M/YYYY')} này ạ.`,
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
      const channel = await this.channel('ncc8_channel_id');
      const msg = await channel.send(content, this.SCHEDULE_MENTIONS, [], true);
      await this.cfg.set(
        'schedule_message_id',
        `${channel.id}/${msg.id}`,
        'bot',
      );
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

  async sendConfession(confessionContent: string) {
    try {
      const msg = confessionContent.trim();
      if (!msg) return;

      const messageContent =
        `💌 New Confession:\n${msg}` +
        '\n------------------THE END-----------------\n';

      const content: ChannelMessageContent = {
        mk: [{ type: EMarkdownType.PRE, s: 0, e: messageContent.length }],
        t: messageContent,
      };

      return await (
        await this.channel('ncc8_channel_id')
      ).send(
        content,
        [],
        [],
        false,
        false,
        this.cfg.get('confession_topic_id'),
      );
    } catch (error) {
      this.ncc8Log(error, 'Error sending confession message:');
    }
  }

  async remindUploadNcc8Audio() {
    try {
      const content: ChannelMessageContent = {
        t: this.cfg.get('upload_remind_text'),
      };

      const mentions: Array<ApiMessageMention> = [
        {
          username: 'here',
        },
      ];

      return await (
        await this.channel('audio_channel_id')
      ).send(content, mentions, [], true);
    } catch (error) {
      this.ncc8Log(error, 'Error sending audio upload reminder:');
    }
  }

  async remindRecordNcc8Audio() {
    try {
      const content: ChannelMessageContent = {
        t: this.cfg.get('record_remind_text'),
      };

      const mentions: Array<ApiMessageMention> = [
        {
          username: 'here',
        },
      ];

      return await (
        await this.channel('ncc8_channel_id')
      ).send(content, mentions, [], true);
    } catch (error) {
      this.ncc8Log(error, 'Error sending audio record reminder:');
    }
  }

  async openConfessionForm(message: ChannelMessage) {
    try {
      const channel = await this.client.channels.fetch(message.channel_id);
      const interactive = new InteractiveBuilder('NCC8 Confession')
        .setDescription(
          'Nơi bạn có thể gửi confession ẩn danh đến NCC8. Hãy chia sẻ những suy nghĩ, tâm sự của bạn nhé! ❤️',
        )
        .addInputField(
          this.CONFESSION_INPUT_ID,
          'Nội dung confession',
          'Nhập confession của bạn tại đây...',
          { textarea: true },
        )
        .build();

      const components = new ButtonBuilder()
        .addButton(
          this.CONFESSION_SAVE_BUTTON_ID + '_' + message.id,
          'Save',
          EButtonMessageStyle.SUCCESS,
        )
        .addButton(
          this.CONFESSION_CANCEL_BUTTON_ID + '_' + message.id,
          'Cancel',
          EButtonMessageStyle.DANGER,
        )
        .build();

      const content: ChannelMessageContent = {
        embed: [interactive],
        components: [{ components }],
      };

      return await channel.sendEphemeral(
        message.sender_id,
        content,
        message.id,
      );
    } catch (error) {
      this.ncc8Log(error, 'Error opening confession form:');
      throw error;
    }
  }

  // ponytail: in-memory lock per form, single bot instance only; use Redis if scaled out
  private readonly formsInFlight = new Set<string>();

  private readonly formTokens = new Map<string, string>();
  mintFormToken(userId: string) {
    const t = randomBytes(6).toString('hex');
    this.formTokens.set(t, userId);
    return `${t}.`;
  }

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
    if (
      [
        this.CONFIG_SAVE_BUTTON_ID,
        this.CONFIG_CANCEL_BUTTON_ID,
        this.CONFIG_MENU_BUTTON_ID,
        this.CHI_CREATE_BUTTON_ID,
        this.CHI_CANCEL_BUTTON_ID,
      ].some((id) => payload.button_id.startsWith(id))
    ) {
      this.logger.warn(
        `[form] admin button without token button=${payload.button_id} user=${payload.user_id}`,
      );
      return null;
    }
    return payload;
  }

  async ncc8SubmitFormController(payload: MessageButtonClicked) {
    // Form stays clickable until send + deleteEphemeral finish (SDK queues sends),
    // so double-clicks arrive while the first click is still processing.
    const tag = `button=${payload.button_id} form=${payload.message_id} user=${payload.user_id}`;
    if (this.formsInFlight.has(payload.message_id)) {
      this.logger.warn(`[form] duplicate click skipped ${tag}`);
      return;
    }
    this.logger.log(`[form] click ${tag}`);
    this.formsInFlight.add(payload.message_id);
    const start = Date.now();
    try {
      return await this.routeFormButton(payload);
    } finally {
      this.formsInFlight.delete(payload.message_id);
      this.logger.log(`[form] done in ${Date.now() - start}ms ${tag}`);
    }
  }

  private routeFormButton(payload: MessageButtonClicked) {
    if (payload.button_id.startsWith(this.CONFESSION_SAVE_BUTTON_ID)) {
      return this.handleConfessionFormSubmit(payload);
    }
    if (payload.button_id.startsWith(this.CONFESSION_CANCEL_BUTTON_ID)) {
      return this.handleConfessionFormCancel(payload);
    }
    if (payload.button_id.startsWith(this.CONFIG_SAVE_BUTTON_ID)) {
      return this.handleConfigFormSubmit(payload);
    }
    if (payload.button_id.startsWith(this.CONFIG_CANCEL_BUTTON_ID)) {
      return this.closeForm(payload);
    }
    if (payload.button_id.startsWith(this.CONFIG_MENU_BUTTON_ID)) {
      return this.handleConfigMenu(payload);
    }
    if (payload.button_id.startsWith(this.CHI_CREATE_BUTTON_ID)) {
      return this.handleChiFormSubmit(payload);
    }
    if (payload.button_id.startsWith(this.CHI_CANCEL_BUTTON_ID)) {
      return this.closeForm(payload);
    }
  }

  private async closeForm(payload: MessageButtonClicked) {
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
          `${RESOURCES[key].desc} · ${o ? `đã đổi bởi ${o.updated_by}` : 'mặc định'}`,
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

  private async handleConfigMenu(payload: MessageButtonClicked) {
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
        if (key.startsWith('rate_') && !/^\d+$/.test(value)) {
          lines.push(`❌ ${key}: phải là số (nghìn đồng), chưa lưu`);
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
        lines.push(`✅ ${key} = ${value}`);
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
          'Bot đếm số mỗi người làm MC + Kịch bản / Kỹ thuật trong lịch tháng đó rồi tạo nội dung req chi. ' +
            'Tên đầy đủ và đơn giá sửa trong *ncc8 config.',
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

  async handleConfessionFormSubmit(payload: MessageButtonClicked) {
    try {
      const data = this.extractConfessionText(payload);

      if (!data.text) {
        return;
      }

      await this.sendConfession(data.text);

      const channel = await this.client.channels.fetch(payload.channel_id);
      if (channel) {
        await channel.deleteEphemeral(payload.user_id, payload.message_id);
      }
      const userMessage = await channel.messages.fetch(data.userMsgId);
      if (userMessage) {
        await userMessage.reply({
          t: 'Confession của bạn đã được gửi thành công! Cảm ơn bạn đã chia sẻ ❤️',
        });
      }
    } catch (error) {
      this.ncc8Log(error, 'Error handling confession form submit:');
    }
  }

  private extractConfessionText(payload: MessageButtonClicked): {
    text: string;
    userMsgId: string;
  } {
    const extraData = payload.extra_data;
    const msgId = payload.button_id.split('_').pop();

    if (!extraData) return { text: '', userMsgId: msgId };

    try {
      const parsed = JSON.parse(extraData);
      if (typeof parsed === 'string')
        return { text: parsed.trim(), userMsgId: msgId };

      if (parsed && typeof parsed === 'object') {
        if (typeof parsed[this.CONFESSION_INPUT_ID] === 'string') {
          return {
            text: parsed[this.CONFESSION_INPUT_ID].trim(),
            userMsgId: msgId,
          };
        }

        for (const value of Object.values(parsed)) {
          if (typeof value === 'string' && value.trim()) {
            return {
              text: value.trim(),
              userMsgId: msgId,
            };
          }
        }
      }
    } catch {
      return { text: extraData.trim(), userMsgId: msgId };
    }

    return { text: '', userMsgId: msgId };
  }

  async handleConfessionFormCancel(payload: MessageButtonClicked) {
    try {
      const data = this.extractConfessionText(payload);

      const channel = await this.client.channels.fetch(payload.channel_id);

      if (channel) {
        await channel.deleteEphemeral(payload.user_id, payload.message_id);
      }

      const userMessage = await channel.messages.fetch(data.userMsgId);
      if (userMessage) {
        await userMessage.reply({
          t: 'Confession của bạn đã được hủy. Nếu muốn chia sẻ lại, bạn có thể gửi confession mới nhé! ❤️',
        });
      }
    } catch (error) {
      this.ncc8Log(error, 'Error handling confession form cancel:');
    }
  }
}
