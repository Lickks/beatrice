// @vitest-environment jsdom
/**
 * 删除主机要给回音。
 *
 * 回归的是「删成功了但界面上什么都不显示」——删除是破坏性操作、结果又需要联网确认,
 * 用户唯一能看到的反馈此前只有失败时的红字,于是成功被读成失败。用例断言的是删除
 * 请求确实带对 id 发出、并且成功与失败各自给出对应的 toast,不是只断言按钮渲染。
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AwbRemoteHostsSection } from '../AwbRemoteHostsSection';

const toastMocks = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn() }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('@/lib/toast', () => ({ toast: toastMocks }));
vi.mock('@/hooks/useKnownAwbProjects', () => ({ refreshKnownAwbProjects: vi.fn() }));

const HOST = { id: 'web-1', host: '10.0.0.1', port: 22, user: 'ubuntu', projects: [] };

/** 删除请求的返回可控,其余 RPC(列主机 / 自动测连)给出可用桩。 */
function installRpc(removeError?: Error) {
  const rpc = vi.fn(async (method: string) => {
    if (method === 'ssh_host_list') return { result: { hosts: [HOST] } };
    if (method === 'ssh_host_remove') {
      if (removeError) throw removeError;
      return { result: { id: HOST.id, removed: true } };
    }
    return { result: {} };
  });
  (window as unknown as { electronAPI: unknown }).electronAPI = { awb: { rpc } };
  return rpc;
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

async function clickDelete() {
  // 行上的删除按钮用 aria-label 标识,去掉同名的「测试连接」按钮。
  const button = await screen.findByLabelText('settings.remote.button.remove');
  fireEvent.click(button);
}

describe('AwbRemoteHostsSection 删除主机', () => {
  it('删除按行的 id 发出请求,成功后给成功提示', async () => {
    const rpc = installRpc();
    render(<AwbRemoteHostsSection />);

    await clickDelete();

    // 全量单测并发时组件挂载与确认链偶尔超过 waitFor 默认的 1s。
    await waitFor(
      () => expect(rpc).toHaveBeenCalledWith('ssh_host_remove', { id: 'web-1' }),
      { timeout: 5_000 },
    );
    await waitFor(
      () => expect(toastMocks.success).toHaveBeenCalledWith('settings.remoteControl.awbHosts.removed'),
      { timeout: 5_000 },
    );
    expect(toastMocks.error).not.toHaveBeenCalled();
  });

  it('删除失败只弹错误提示,不误报成功', async () => {
    installRpc(new Error('network down'));
    render(<AwbRemoteHostsSection />);

    await clickDelete();

    await waitFor(() => expect(toastMocks.error).toHaveBeenCalled());
    expect(toastMocks.success).not.toHaveBeenCalled();
  });
});
