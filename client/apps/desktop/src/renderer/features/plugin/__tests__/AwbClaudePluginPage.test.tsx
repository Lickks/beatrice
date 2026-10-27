// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { AwbClaudePluginPage } from '../AwbClaudePluginPage';
import { toast } from '@/lib/toast';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('react-router-dom', () => ({
  useNavigate: () => vi.fn(),
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(async () => true) }),
}));

vi.mock('@/lib/toast', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const listPlugins = vi.fn();
const addPackage = vi.fn();
const importPlugin = vi.fn();

beforeAll(() => {
  (globalThis as unknown as { window: Record<string, unknown> }).window.electronAPI = {
    awb: {
      listPlugins,
      addPackage,
      listLocalPackages: vi.fn(async () => []),
      importPlugin,
      uninstallPlugin: vi.fn(),
      setPluginEnabled: vi.fn(),
    },
  };
});

afterEach(() => {
  listPlugins.mockReset();
  addPackage.mockReset();
  importPlugin.mockReset();
});

describe('AwbClaudePluginPage', () => {
  it('两个引擎的插件各查各的，靠 Tab 切换查看，不合并成一份列表', async () => {
    listPlugins.mockImplementation(async (agent: 'claude-code' | 'codex') => ({
      plugins:
        agent === 'codex'
          ? [{ name: 'codex-only-plugin', enabled: true }]
          : [{ name: 'claude-only-plugin', enabled: true }],
      commands: [],
    }));

    render(<AwbClaudePluginPage />);

    await waitFor(() => {
      expect(listPlugins).toHaveBeenCalledWith('claude-code');
      expect(listPlugins).toHaveBeenCalledWith('codex');
    });

    expect(screen.getByRole('tab', { name: 'Claude Code' })).toBeTruthy();
    const codexTab = screen.getByRole('tab', { name: 'Codex' });

    // 默认停在 Claude Code 这个 tab：只看得到 Claude 的插件，看不到 Codex 的。
    await waitFor(() => {
      expect(screen.getByText('claude-only-plugin')).toBeTruthy();
    });
    expect(screen.queryByText('codex-only-plugin')).toBeNull();

    // 切到 Codex tab：反过来，只看得到 Codex 的插件。
    fireEvent.click(codexTab);
    await waitFor(() => {
      expect(screen.getByText('codex-only-plugin')).toBeTruthy();
    });
    expect(screen.queryByText('claude-only-plugin')).toBeNull();
  });

  it('codex 的开关按服务端是否当场生效给不同提示，别把「下次生效」说成「已生效」', async () => {
    // 开关在详情页里：卡片 → 详情 → 那个按钮（Switch 本身 aria-hidden + 不接事件，
    // 点的是包着它的 button，靠 aria-label 选）。
    listPlugins.mockImplementation(async () => ({
      plugins: [{ name: 'pony', enabled: false }],
      commands: [],
    }));
    const setPluginEnabled = (
      (globalThis as unknown as { window: { electronAPI: { awb: Record<string, unknown> } } }).window
        .electronAPI.awb as { setPluginEnabled: ReturnType<typeof vi.fn> }
    ).setPluginEnabled;

    render(<AwbClaudePluginPage />);
    fireEvent.click(screen.getByRole('tab', { name: 'Codex' }));
    await waitFor(() => expect(screen.getByLabelText('查看 pony 详情')).toBeTruthy());
    fireEvent.click(screen.getByLabelText('查看 pony 详情'));

    // daemon 没在跑：开关照样落库，但不能说成已经生效。
    setPluginEnabled.mockResolvedValue({ name: 'pony', enabled: true, appliedLive: false });
    fireEvent.click(screen.getByLabelText('启用 pony'));
    await waitFor(() => {
      expect(toast.success).toHaveBeenCalledWith('已启用 pony，下次开始新对话时生效');
    });

    (toast.success as unknown as ReturnType<typeof vi.fn>).mockClear();
    // daemon 活着：服务端已经推过去了，当场生效。
    setPluginEnabled.mockResolvedValue({ name: 'pony', enabled: true, appliedLive: true });
    fireEvent.click(screen.getByLabelText('启用 pony'));
    await waitFor(() => {
      expect(toast.success).toHaveBeenCalledWith('已启用 pony');
    });
  });

  it('「添加插件」按当前引擎从 URL 导入；同名时问一句，点覆盖才带 overwrite 重发', async () => {
    listPlugins.mockResolvedValue({ plugins: [], commands: [] });
    addPackage
      .mockResolvedValueOnce({ conflict: true, name: 'fmt' })
      .mockResolvedValueOnce({ conflict: false, name: 'fmt' });

    render(<AwbClaudePluginPage />);
    fireEvent.click(screen.getByRole('tab', { name: 'Codex' }));
    fireEvent.click(screen.getByRole('button', { name: '添加插件' }));
    expect(screen.queryByText('手动创建')).toBeNull(); // 插件没有手动创建
    fireEvent.click(screen.getByText('从 URL 导入'));
    fireEvent.change(screen.getByLabelText('链接'), { target: { value: ' https://github.com/a/b ' } });
    fireEvent.click(screen.getByRole('button', { name: '导入' }));

    await waitFor(() => expect(screen.getByText(/已有同名插件「fmt」/)).toBeTruthy());
    expect(addPackage).toHaveBeenLastCalledWith({
      source: 'url', url: 'https://github.com/a/b', kind: 'plugin', agent: 'codex', overwrite: false,
    });
    fireEvent.click(screen.getByRole('button', { name: '覆盖' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('已安装插件 fmt'));
    expect(addPackage).toHaveBeenLastCalledWith(expect.objectContaining({ agent: 'codex', overwrite: true }));
  });

  it('「从本地导入」沿用原来的选文件夹 / 压缩包流程', async () => {
    listPlugins.mockResolvedValue({ plugins: [], commands: [] });
    importPlugin.mockResolvedValue({ canceled: true });
    render(<AwbClaudePluginPage />);
    fireEvent.click(screen.getByRole('button', { name: '添加插件' }));
    fireEvent.click(screen.getByText('从本地导入'));
    fireEvent.click(screen.getByRole('button', { name: '选择 .zip…' }));
    await waitFor(() => expect(importPlugin).toHaveBeenCalledWith({ agent: 'claude-code', mode: 'file' }));
  });

  it('从 URL 导入的插件详情里有「从来源更新」：覆盖重装，原来停用的再停回去', async () => {
    listPlugins.mockResolvedValue({
      plugins: [{ name: 'fmt', enabled: false, sourceUrl: 'https://github.com/a/b/tree/main/fmt' }, { name: 'plain' }],
      commands: [],
    });
    addPackage.mockResolvedValue({ conflict: false, name: 'fmt' });
    const setPluginEnabled = (
      (globalThis as unknown as { window: { electronAPI: { awb: Record<string, unknown> } } }).window
        .electronAPI.awb as { setPluginEnabled: ReturnType<typeof vi.fn> }
    ).setPluginEnabled;
    setPluginEnabled.mockClear();

    render(<AwbClaudePluginPage />);
    await waitFor(() => expect(screen.getByLabelText('查看 plain 详情')).toBeTruthy());
    fireEvent.click(screen.getByLabelText('查看 plain 详情'));
    expect(screen.queryByRole('button', { name: '从来源更新' })).toBeNull(); // 没有来源的不显示
    fireEvent.click(screen.getByRole('button', { name: /返回插件列表/ }));
    fireEvent.click(screen.getByLabelText('查看 fmt 详情'));
    fireEvent.click(screen.getByRole('button', { name: '从来源更新' }));

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('已从来源更新 fmt'));
    expect(addPackage).toHaveBeenCalledWith({
      kind: 'plugin', agent: 'claude-code', source: 'url', url: 'https://github.com/a/b/tree/main/fmt', overwrite: true,
    });
    expect(setPluginEnabled).toHaveBeenCalledWith('fmt', false, 'claude-code', undefined);
  });

  it('「从本机复制」能多选；同名的汇总后选「全部跳过」只装不同名的，选「全部覆盖」带 overwrite 再装', async () => {
    listPlugins.mockResolvedValue({ plugins: [], commands: [] });
    const awb = (globalThis as unknown as { window: { electronAPI: { awb: Record<string, ReturnType<typeof vi.fn>> } } })
      .window.electronAPI.awb;
    awb.listLocalPackages.mockResolvedValue([
      { name: 'a', description: '', path: '/p/a', source: 'm' },
      { name: 'b', description: '', path: '/p/b', source: 'm' },
      { name: 'c', description: '', path: '/p/c', source: 'm' },
    ]);
    addPackage.mockImplementation(async (p: { path: string; overwrite: boolean }) =>
      p.path === '/p/a' && !p.overwrite ? { conflict: true, name: 'a' } : { conflict: false, name: p.path.slice(3) });

    render(<AwbClaudePluginPage />);
    const pick = async () => {
      fireEvent.click(screen.getByRole('button', { name: '添加插件' }));
      fireEvent.click(screen.getByText('从本机复制'));
      await waitFor(() => expect(screen.getByLabelText(/^a/)).toBeTruthy());
      fireEvent.click(screen.getByLabelText(/^a/));
      fireEvent.click(screen.getByLabelText(/^b/));
      fireEvent.click(screen.getByRole('button', { name: '复制 2 个' }));
      await waitFor(() => expect(screen.getByText(/已有同名插件：「a」/)).toBeTruthy());
    };

    await pick();
    fireEvent.click(screen.getByRole('button', { name: '全部跳过' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('已复制 1 个插件，跳过 1 个'));
    expect(addPackage.mock.calls.map(([p]) => [p.path, p.overwrite])).toEqual([['/p/a', false], ['/p/b', false]]);

    addPackage.mockClear();
    await pick();
    fireEvent.click(screen.getByRole('button', { name: '全部覆盖' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('已复制 2 个插件'));
    expect(addPackage.mock.calls.map(([p]) => [p.path, p.overwrite])).toEqual([
      ['/p/a', false], ['/p/b', false], ['/p/a', true],
    ]);
  });

  it('「从本机复制」能一键全选，再点一次全部取消', async () => {
    listPlugins.mockResolvedValue({ plugins: [], commands: [] });
    const awb = (globalThis as unknown as { window: { electronAPI: { awb: Record<string, ReturnType<typeof vi.fn>> } } })
      .window.electronAPI.awb;
    awb.listLocalPackages.mockResolvedValue([
      { name: 'a', description: '', path: '/p/a', source: 'm' },
      { name: 'b', description: '', path: '/p/b', source: 'm' },
    ]);
    render(<AwbClaudePluginPage />);
    fireEvent.click(screen.getByRole('button', { name: '添加插件' }));
    fireEvent.click(screen.getByText('从本机复制'));
    fireEvent.click(await screen.findByLabelText('全选（2 个）'));
    expect(screen.getByRole('button', { name: '复制 2 个' })).toBeTruthy();
    fireEvent.click(screen.getByLabelText('全选（2 个）'));
    expect((screen.getByLabelText(/^a/) as HTMLInputElement).checked).toBe(false);
  });
});

