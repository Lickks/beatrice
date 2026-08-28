import { describe, expect, it } from 'vitest';

import { resolveAwbWorkspaceTarget } from '../awbWorkspaceTarget';

describe('resolveAwbWorkspaceTarget', () => {
  it('binds an AWB workspace path to the awb host', () => {
    expect(resolveAwbWorkspaceTarget('awb://epm-platform')).toEqual({
      remoteHostId: 'awb',
      workspaceKind: 'project',
    });
  });

  it('binds an SSH project to that box, not to awb', () => {
    // 写成 awb 会得到 host 与路径自相矛盾的行:cc-mgr 按 host 找不到对应的 SSH 配置,
    // 而 isAwbBackedSession 又按 ssh:// 前缀认它是 Server 会话。
    expect(resolveAwbWorkspaceTarget('ssh://build-box/srv/app')).toEqual({
      remoteHostId: 'build-box',
      workspaceKind: 'project',
    });
  });

  it('treats the AWB default workspace as a dialogue', () => {
    expect(resolveAwbWorkspaceTarget('awb://default')).toEqual({
      remoteHostId: 'awb',
      workspaceKind: 'dialogue',
    });
  });
});
