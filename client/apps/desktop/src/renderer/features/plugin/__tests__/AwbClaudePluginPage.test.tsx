// @vitest-environment jsdom

import { render, screen, waitFor } from '@testing-library/react';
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
  it('查两个引擎各自的插件，不合并成一份列表', async () => {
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

    expect(screen.getByText('Claude Code 插件', { exact: false })).toBeTruthy();
    expect(screen.getByText('Codex 插件', { exact: false })).toBeTruthy();
    await waitFor(() => {
      expect(screen.getByText('claude-only-plugin')).toBeTruthy();
      expect(screen.getByText('codex-only-plugin')).toBeTruthy();
    });
  });
});
