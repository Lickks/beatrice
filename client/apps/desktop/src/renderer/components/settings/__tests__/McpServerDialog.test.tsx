// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CustomMcpConfig } from '@/../shared/customMcp';

import { McpServerDialog } from '../McpServerDialog';

const mcpMocks = vi.hoisted(() => ({
  createCustomMcpServer: vi.fn(),
  updateCustomMcpServer: vi.fn(),
  readCustomMcpToken: vi.fn(),
}));

vi.mock('@/lib/customMcpServers', () => ({
  createCustomMcpServer: mcpMocks.createCustomMcpServer,
  updateCustomMcpServer: mcpMocks.updateCustomMcpServer,
  readCustomMcpToken: mcpMocks.readCustomMcpToken,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

beforeEach(() => {
  mcpMocks.createCustomMcpServer.mockReset().mockResolvedValue(undefined);
  mcpMocks.updateCustomMcpServer.mockReset().mockResolvedValue(undefined);
  mcpMocks.readCustomMcpToken.mockReset().mockResolvedValue(null);
});

afterEach(cleanup);

describe('McpServerDialog — transport 切换字段', () => {
  it('默认 http:显示 URL/请求头字段,不显示命令/参数/环境变量', () => {
    render(<McpServerDialog onSaved={vi.fn()} onClose={vi.fn()} />);
    expect(screen.getByPlaceholderText('settings.mcp.fields.urlPlaceholder')).toBeTruthy();
    expect(
      screen.queryByPlaceholderText('settings.mcp.fields.commandPlaceholder'),
    ).toBeNull();
  });

  it('切到 stdio:显示命令/参数/环境变量,不再显示 URL/请求头', () => {
    render(<McpServerDialog onSaved={vi.fn()} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('tab', { name: 'stdio' }));
    expect(screen.getByPlaceholderText('settings.mcp.fields.commandPlaceholder')).toBeTruthy();
    expect(screen.getByPlaceholderText('settings.mcp.fields.argsPlaceholder')).toBeTruthy();
    expect(screen.getByPlaceholderText('settings.mcp.fields.envNamePlaceholder')).toBeTruthy();
    expect(screen.queryByPlaceholderText('settings.mcp.fields.urlPlaceholder')).toBeNull();
    expect(screen.queryByPlaceholderText('settings.mcp.fields.headerNamePlaceholder')).toBeNull();
  });
});

describe('McpServerDialog — stdio 保存', () => {
  it('命令为空时报错,不调用 createCustomMcpServer', async () => {
    render(<McpServerDialog onSaved={vi.fn()} onClose={vi.fn()} />);
    fireEvent.change(screen.getByPlaceholderText('settings.mcp.fields.namePlaceholder'), {
      target: { value: 'Blender' },
    });
    fireEvent.click(screen.getByRole('tab', { name: 'stdio' }));
    fireEvent.click(screen.getByText('settings.mcp.save'));
    await waitFor(() => expect(mcpMocks.createCustomMcpServer).not.toHaveBeenCalled());
  });

  it('填好命令/多行参数/环境变量后保存,args 按行拆分、env 组装成对象', async () => {
    const onSaved = vi.fn();
    render(<McpServerDialog onSaved={onSaved} onClose={vi.fn()} />);
    fireEvent.change(screen.getByPlaceholderText('settings.mcp.fields.namePlaceholder'), {
      target: { value: 'Blender' },
    });
    fireEvent.click(screen.getByRole('tab', { name: 'stdio' }));
    fireEvent.change(screen.getByPlaceholderText('settings.mcp.fields.commandPlaceholder'), {
      target: { value: 'node' },
    });
    fireEvent.change(screen.getByPlaceholderText('settings.mcp.fields.argsPlaceholder'), {
      target: { value: 'C:\\tools\\mcp with space.js\n--verbose' },
    });
    fireEvent.change(screen.getByPlaceholderText('settings.mcp.fields.envNamePlaceholder'), {
      target: { value: 'API_KEY' },
    });
    fireEvent.change(screen.getByPlaceholderText('settings.mcp.fields.envValuePlaceholder'), {
      target: { value: 'secret' },
    });
    fireEvent.click(screen.getByText('settings.mcp.save'));

    await waitFor(() => expect(mcpMocks.createCustomMcpServer).toHaveBeenCalledTimes(1));
    const [savedConfig] = mcpMocks.createCustomMcpServer.mock.calls[0] as [CustomMcpConfig, string];
    expect(savedConfig.transport).toBe('stdio');
    expect(savedConfig.command).toBe('node');
    expect(savedConfig.args).toEqual(['C:\\tools\\mcp with space.js', '--verbose']);
    expect(savedConfig.env).toEqual({ API_KEY: 'secret' });
    expect(savedConfig.url).toBeUndefined();
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  });

  it('编辑态回填已有 stdio 配置的 command/args/env', () => {
    const initial: CustomMcpConfig = {
      id: 'custom_blender',
      name: 'Blender',
      transport: 'stdio',
      command: 'uvx',
      args: ['blender-mcp', '--port', '9876'],
      env: { BLENDER_HOST: '127.0.0.1' },
    };
    render(<McpServerDialog initial={initial} onSaved={vi.fn()} onClose={vi.fn()} />);
    expect(
      (screen.getByPlaceholderText('settings.mcp.fields.commandPlaceholder') as HTMLInputElement)
        .value,
    ).toBe('uvx');
    expect(
      (screen.getByPlaceholderText('settings.mcp.fields.argsPlaceholder') as HTMLTextAreaElement)
        .value,
    ).toBe('blender-mcp\n--port\n9876');
    expect(
      (screen.getByPlaceholderText('settings.mcp.fields.envNamePlaceholder') as HTMLInputElement)
        .value,
    ).toBe('BLENDER_HOST');
  });
});
