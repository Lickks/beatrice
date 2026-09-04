/**
 * getRemoteCodexTransport 的 AWB/SSH 分流判据, 以及决策 7 的 AWB-backed 记账。
 *
 * `isAwbCodexRemoteHost` 判据抄 remote-claude-route.ts 的 resolveRemoteClaudeRoute:
 * `getRemoteCodexTransport(remoteHostId)` 只拿得到 remoteHostId、没有 workingDir,
 * 单判 `isAwbRemoteHostId` 会把 ssh://project 会话(remoteHostId 是真实 ssh host id,
 * 不是 'awb')整类漏判成"上游原生 SSH", 落进 getRemoteSshPool() —— 而产品模式下
 * 那个池子查不到(pool 从桌面本机 ~/.ssh/config hydrate, 产品模式的 SSH host 配置
 * 在 Server 侧, 两边对不上号)。所以产品模式下任何非空 remoteHostId 都按 AWB-backed
 * 处理, 这一维度替代了缺失的 workingDir。
 *
 * 两条工作目录对应的 remoteHostId 取值各留一条 (CLAUDE.md「SSH 项目也是 AWB 项目」):
 *   - awb:// 工作区会话: remoteHostId 恒为 'awb'
 *   - ssh://project 会话: remoteHostId 是真实 ssh host id, 不是 'awb'
 * 后者按产品模式开/关各测一条 —— 开(默认, 这个 fork 的常态)判 true, 关(上游原生
 * 桌面, 真有一台 pool 里的机器)判 false。
 */

import { describe, expect, it, beforeEach, vi } from 'vitest';

const resolveAwbCodexProxyActive = vi.fn(async () => true);
vi.mock('../codex-cc.js', () => ({
  resolveAwbCodexProxyActive: (...args: unknown[]) => resolveAwbCodexProxyActive(...args),
}));

import {
  isAwbCodexRemoteHost,
  markCodexThreadAwbBacked,
  clearCodexThreadAwbBacked,
  isCodexThreadAwbBacked,
  resolveCodexRemoteProxyActive,
} from '../index.js';

/** isAwbProductModeEnabled() 每次调用都现读 process.env, 测试内可以直接扳。 */
function withProductMode<T>(enabled: boolean, run: () => T): T {
  const prevProduct = process.env.AWB_PRODUCT_MODE;
  const prevCindy = process.env.CINDY_AWB_PRODUCT;
  process.env.AWB_PRODUCT_MODE = enabled ? '1' : '0';
  delete process.env.CINDY_AWB_PRODUCT;
  try {
    return run();
  } finally {
    if (prevProduct === undefined) delete process.env.AWB_PRODUCT_MODE;
    else process.env.AWB_PRODUCT_MODE = prevProduct;
    if (prevCindy === undefined) delete process.env.CINDY_AWB_PRODUCT;
    else process.env.CINDY_AWB_PRODUCT = prevCindy;
  }
}

describe('isAwbCodexRemoteHost (getRemoteCodexTransport 分流判据)', () => {
  it('awb:// 工作区会话的 remoteHostId=\'awb\' → 走 AWB transport (不分产品模式)', () => {
    withProductMode(false, () => expect(isAwbCodexRemoteHost('awb')).toBe(true));
    withProductMode(true, () => expect(isAwbCodexRemoteHost('awb')).toBe(true));
  });

  it('ssh://project 会话(remoteHostId 是真实 ssh host id) + 产品模式开 → AWB transport', () => {
    withProductMode(true, () => {
      expect(isAwbCodexRemoteHost('my-remote-box')).toBe(true);
    });
  });

  it('ssh://project 会话(remoteHostId 是真实 ssh host id) + 产品模式关 → 落回 SSH pool', () => {
    withProductMode(false, () => {
      expect(isAwbCodexRemoteHost('my-remote-box')).toBe(false);
    });
  });
});

describe('决策 7: codexThreadAwbBacked 记账', () => {
  const threadId = 'thread-abc-123';

  beforeEach(() => {
    clearCodexThreadAwbBacked(threadId);
  });

  it('awb:// 工作目录 (remoteHostId=\'awb\') 记为 AWB-backed', () => {
    markCodexThreadAwbBacked(threadId, 'awb://myws', 'awb');
    expect(isCodexThreadAwbBacked(threadId)).toBe(true);
  });

  it('ssh://project 工作目录记为 AWB-backed (即便 remoteHostId 是真实 host id)', () => {
    markCodexThreadAwbBacked(threadId, 'ssh://my-remote-box/srv/app', 'my-remote-box');
    expect(isCodexThreadAwbBacked(threadId)).toBe(true);
  });

  it('本机 / 真实 SSH 会话的绝对路径工作目录不记为 AWB-backed', () => {
    markCodexThreadAwbBacked(threadId, '/home/dev/project', undefined);
    expect(isCodexThreadAwbBacked(threadId)).toBe(false);
  });

  it('clearCodexThreadAwbBacked 之后查询回落到 false (防无界增长的对称清理)', () => {
    markCodexThreadAwbBacked(threadId, 'awb://myws', 'awb');
    expect(isCodexThreadAwbBacked(threadId)).toBe(true);
    clearCodexThreadAwbBacked(threadId);
    expect(isCodexThreadAwbBacked(threadId)).toBe(false);
  });

  it('没登记过的 threadId 一律当非 AWB, 不改变现状', () => {
    expect(isCodexThreadAwbBacked('never-seen-thread')).toBe(false);
  });
});

describe('resolveCodexRemoteProxyActive (prepareCodexExtraSpawnConfig 的 codexProxyActive 判据)', () => {
  beforeEach(() => {
    resolveAwbCodexProxyActive.mockClear();
  });

  it('AWB-backed (remoteHostId=\'awb\') 时查 Server proxy 真实状态', async () => {
    resolveAwbCodexProxyActive.mockResolvedValueOnce(true);
    await expect(resolveCodexRemoteProxyActive('awb')).resolves.toBe(true);
    expect(resolveAwbCodexProxyActive).toHaveBeenCalledTimes(1);
  });

  it('产品模式下的 ssh host id 也算 AWB-backed, 同样查 Server proxy', async () => {
    await withProductMode(true, async () => {
      resolveAwbCodexProxyActive.mockResolvedValueOnce(true);
      await expect(resolveCodexRemoteProxyActive('my-remote-box')).resolves.toBe(true);
      expect(resolveAwbCodexProxyActive).toHaveBeenCalledTimes(1);
    });
  });

  it('非产品模式下的真实 SSH remote host 恒 false, 不查 RPC (维持改动前行为)', async () => {
    await withProductMode(false, async () => {
      await expect(resolveCodexRemoteProxyActive('my-remote-box')).resolves.toBe(false);
      expect(resolveAwbCodexProxyActive).not.toHaveBeenCalled();
    });
  });
});
