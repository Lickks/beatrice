import { describe, expect, it } from 'vitest';

import { AWB_REMOTE_HOST_ID, isAwbBackedSession } from './base-agent.js';

/**
 * 两个引擎共用的 awbBacked 判据。三条臂必须同时成立 —— 漏掉任何一条的失败方式都不是
 * 报错,而是静默走错分支(AWB 会话丢改动集 / SSH 项目拿本机不存在的路径跑 git)。
 */
describe('isAwbBackedSession', () => {
  it('awb:// 与 ssh:// 两种工作目录都算 AWB-backed', () => {
    // awb:// 臂:调用方没带 remoteHostId 也必须成立
    expect(isAwbBackedSession('awb://default', null)).toBe(true);
    expect(isAwbBackedSession('awb://proj-a/sub/dir', undefined)).toBe(true);
    // ssh:// 臂:remoteHostId 是真实 ssh host id,不是 'awb'
    expect(isAwbBackedSession('ssh://web-1/srv/app', 'web-1')).toBe(true);
    expect(isAwbBackedSession('ssh://web-1/srv/app', null)).toBe(true);
  });

  it('remoteHostId 为 awb 时成立,与 workingDir 拼写无关', () => {
    expect(isAwbBackedSession('awb://default', AWB_REMOTE_HOST_ID)).toBe(true);
    expect(isAwbBackedSession('default', AWB_REMOTE_HOST_ID)).toBe(true);
    expect(isAwbBackedSession(null, ' awb ')).toBe(true);
  });

  it('桌面本机会话不算 AWB-backed', () => {
    expect(isAwbBackedSession('/home/dev/proj', null)).toBe(false);
    expect(isAwbBackedSession('C:\\Users\\dev\\proj', undefined)).toBe(false);
    expect(isAwbBackedSession('', '')).toBe(false);
    expect(isAwbBackedSession(null, null)).toBe(false);
    // 相近但不同的 host id 不能命中
    expect(isAwbBackedSession('/home/dev/proj', 'awb-2')).toBe(false);
  });
});
