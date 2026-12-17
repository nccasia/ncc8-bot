import { ResourceConfigService } from '@app/services/resource-config.service';
import { InternalScheduleCommand } from './ncc8';

describe('*ncc8 off / on', () => {
  const setup = () => {
    process.env.ADMIN_USER_IDS = '1';
    const repo = { save: async (row: unknown) => row };
    const cfg = new ResourceConfigService(
      repo as any,
      { emit: jest.fn() } as any,
    );
    const form = { name: 'req', aliases: ['request'] };
    const forms = {
      list: () => [form],
      find: (n: string) =>
        [form.name, ...form.aliases].includes(n) ? form : undefined,
      open: jest.fn(),
    };
    const ncc8 = {
      previewSchedule: async () => 'lịch',
      syncWorkSchedule: jest.fn(),
    };
    const cmd = new InternalScheduleCommand(
      ncc8 as any,
      cfg,
      forms as any,
      {} as any,
    );
    const run = async (text: string, sender_id: string): Promise<string> =>
      ((await cmd.execute(text.split(' '), { sender_id } as any)) as any)?.msg
        .t;
    return { run, forms, ncc8 };
  };

  it('shows the reason publicly, also via alias, until switched on', async () => {
    const { run, forms } = setup();
    await run('off request kênh đang bảo trì', '1');
    expect(await run('req bài hát', '2')).toContain('kênh đang bảo trì');
    expect(await run('request', '1')).toContain('kênh đang bảo trì');
    expect(forms.open).not.toHaveBeenCalled();
    await run('on req', '1');
    await run('req', '2');
    expect(forms.open).toHaveBeenCalledTimes(1);
  });

  it('needs an admin, a reason and a user-facing command', async () => {
    const { run, forms } = setup();
    expect(await run('off req abc', '2')).toContain('Chỉ admin');
    expect(await run('off req', '1')).toContain('Cần lý do');
    expect(await run('off config abc', '1')).toContain('Không có lệnh');
    await run('req', '2');
    expect(forms.open).toHaveBeenCalled();
  });

  it('keeps schedule sync for admins while schedule is off', async () => {
    const { run, ncc8 } = setup();
    await run('off schedule nghỉ tết', '1');
    expect(await run('schedule view', '2')).toContain('nghỉ tết');
    expect(await run('schedule sync', '2')).toContain('nghỉ tết');
    expect(await run('schedule sync', '1')).toContain('Đã cập nhật');
    expect(ncc8.syncWorkSchedule).toHaveBeenCalledTimes(1);
  });
});
