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

beforeAll(() => {
  (globalThis as unknown as { window: Record<string, unknown> }).window.electronAPI = {
    awb: {
      listPlugins,
      importPlugin: vi.fn(),
      uninstallPlugin: vi.fn(),
      setPluginEnabled: vi.fn(),
    },
  };
});

afterEach(() => {
  listPlugins.mockReset();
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
});
