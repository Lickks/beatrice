// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { AwbClaudePluginPage } from '../AwbClaudePluginPage';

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
});
