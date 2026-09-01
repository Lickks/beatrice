/**
 * 授权闸与上报目标的锁（需求 §4.3 / §4.4 / §6）。
 *
 * 「未登录时不去读用户偏好」「读取失败是 unknown 而不是 denied」这两条容易被后人顺手改掉，
 * 所以各有一条独立用例钉住。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { evaluateGate, isManualUploadAvailable, type ConsentGateDeps } from '../consentGate';
import { isTargetConfigured, resolveLogUploadTarget } from '../logUploadTarget';
import type { LogUploadTarget } from '../types';

const readAwbSessionCredentials = vi.hoisted(() => vi.fn());

vi.mock('../../awb/store', () => ({ readAwbSessionCredentials }));

function gate(overrides: Partial<ConsentGateDeps> = {}): ConsentGateDeps {
  return {
    isTargetConfigured: () => true,
    refreshFromDisk: () => undefined,
    readCrashAutoUploadEnabled: () => true,
    ...overrides,
  };
}

describe('evaluateGate', () => {
  it('手动上传：已登录 ⇒ 放行', () => {
    expect(evaluateGate(gate(), 'manual')).toEqual({ kind: 'allowed' });
  });

  it('手动上传不看崩溃开关（点击本身即这一次的意图）', () => {
    const deps = gate({ readCrashAutoUploadEnabled: () => false });
    expect(evaluateGate(deps, 'manual')).toEqual({ kind: 'allowed' });
  });

  it('未登录 ⇒ denied(not-configured)，且不去读任何持久偏好', () => {
    const refresh = vi.fn();
    const read = vi.fn(() => true);
    const deps = gate({
      isTargetConfigured: () => false,
      refreshFromDisk: refresh,
      readCrashAutoUploadEnabled: read,
    });
    for (const reason of ['manual', 'crash-immediate', 'crash-backfill'] as const) {
      expect(evaluateGate(deps, reason)).toEqual({ kind: 'denied', reason: 'not-configured' });
    }
    // 没有可传的目标时不该去碰用户的持久状态。
    expect(refresh).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it('自动路径：崩溃开关关闭 ⇒ denied(crash-auto-off)', () => {
    const deps = gate({ readCrashAutoUploadEnabled: () => false });
    expect(evaluateGate(deps, 'crash-immediate')).toEqual({
      kind: 'denied',
      reason: 'crash-auto-off',
    });
    expect(evaluateGate(deps, 'crash-backfill')).toEqual({
      kind: 'denied',
      reason: 'crash-auto-off',
    });
  });

  it('自动路径每次判定都先现读盘（跨实例关掉开关必须立刻生效）', () => {
    const refresh = vi.fn();
    const deps = gate({ refreshFromDisk: refresh });
    evaluateGate(deps, 'crash-immediate');
    evaluateGate(deps, 'crash-backfill');
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('现读盘本身抛异常 ⇒ unknown', () => {
    const deps = gate({
      refreshFromDisk: () => {
        throw new Error('EPERM');
      },
    });
    expect(evaluateGate(deps, 'crash-backfill')).toEqual({ kind: 'unknown' });
  });

  /**
   * 2026-08-04 review P2 的回归锁：真实依赖（`createOverrideSettingsFile` store）读到坏 JSON 时
   * 会**吞掉异常返回默认值**，于是「文件损坏」与「用户明确关掉开关」在返回值上无法区分。闸把
   * 前者判成 denied 的后果是 `runUpload` 清空待补传标记——一次设置文件读取故障就永久丢掉崩溃
   * 现场。接线层（`index.ts` 的 `gateDeps`）因此必须在探到「文件在但解析不出来」时抛出；
   * 这里锁住「抛出 ⇒ unknown ⇒ 标记保留」这条链的前半段。
   */
  it('⚠️ 崩溃开关记录不可读 ⇒ unknown，绝不能是 denied（denied 会清空崩溃标记）', () => {
    const verdict = evaluateGate(
      gate({
        readCrashAutoUploadEnabled: () => {
          throw new Error('unreadable');
        },
      }),
      'crash-backfill',
    );
    expect(verdict).toEqual({ kind: 'unknown' });
    expect(verdict.kind).not.toBe('denied');
  });

  /**
   * 上一条的反面（2026-08-04 review P2）：把「读不出来 ⇒ unknown」做进闸之后，手动上传
   * 也会被崩溃开关的读取故障牵连，于是「崩溃自动上传偏好文件损坏」把用户主动点的上传一并
   * 堵掉，恰好是最需要交日志的时候。手动路径的放行条件里本来就没有这个开关，所以**连读都不该读**。
   */
  it('⚠️ 手动路径不读崩溃开关：开关记录不可读也照样放行', () => {
    const read = vi.fn<() => boolean>(() => {
      throw new Error('unreadable');
    });
    const deps = gate({ readCrashAutoUploadEnabled: read });
    expect(evaluateGate(deps, 'manual')).toEqual({ kind: 'allowed' });
    expect(read).not.toHaveBeenCalled();
  });

  it('手动路径连开关本身都不看：关着也放行', () => {
    const read = vi.fn<() => boolean>(() => false);
    expect(evaluateGate(gate({ readCrashAutoUploadEnabled: read }), 'manual')).toEqual({
      kind: 'allowed',
    });
    expect(read).not.toHaveBeenCalled();
  });
});

describe('isManualUploadAvailable', () => {
  it('已登录 ⇒ true', () => {
    expect(isManualUploadAvailable(gate())).toBe(true);
  });

  it('未登录 ⇒ false', () => {
    expect(isManualUploadAvailable(gate({ isTargetConfigured: () => false }))).toBe(false);
  });
});

describe('isTargetConfigured', () => {
  const full: LogUploadTarget = { serverUrl: 'https://node.example.com', operator: 'marcus' };

  it('有目标 ⇒ true', () => {
    expect(isTargetConfigured(full)).toBe(true);
  });

  it('null ⇒ false（没有可传的服务器 = 功能整体关闭）', () => {
    expect(isTargetConfigured(null)).toBe(false);
  });
});

/**
 * 目标解析：上报去向 = 当前登录的那台 Server。
 *
 * 这一层的每种坏形态都必须落在「返回 null」而不是「照用」——未登录时产生任何字节都是错的，
 * 而抛异常会把启动路径和崩溃收尾路径一起拖下水。
 */
describe('resolveLogUploadTarget（当前登录的 Server）', () => {
  const profile = {
    user: 'marcus',
    operator: 'marcus',
    displayName: 'Marcus',
    controlAccessToken: 'c',
    controlExpiresAt: 0,
    nodeId: 'n1',
    nodeUrl: 'https://node.example.com',
    nodeAccessToken: 'n',
    nodeExpiresAt: 0,
  };

  beforeEach(() => {
    readAwbSessionCredentials.mockReset();
  });

  it('已登录 ⇒ 取当前会话的节点地址与 operator', () => {
    readAwbSessionCredentials.mockReturnValue(profile);
    expect(resolveLogUploadTarget()).toEqual({
      serverUrl: 'https://node.example.com',
      operator: 'marcus',
    });
  });

  it('⚠️ 产出对象只有两个字段：token 绝不进上报目标（它会被写进本机日志）', () => {
    readAwbSessionCredentials.mockReturnValue(profile);
    expect(Object.keys(resolveLogUploadTarget()!).sort()).toEqual(['operator', 'serverUrl']);
  });

  it('未登录 ⇒ null（功能整体关闭）', () => {
    readAwbSessionCredentials.mockReturnValue(null);
    expect(resolveLogUploadTarget()).toBeNull();
  });

  it('读取凭证抛异常 ⇒ null，不抛（调用点在启动与崩溃收尾路径上）', () => {
    readAwbSessionCredentials.mockImplementation(() => {
      throw new Error('keychain unavailable');
    });
    expect(resolveLogUploadTarget()).toBeNull();
  });

  it.each([
    ['nodeUrl 空串', { ...profile, nodeUrl: '' }],
    ['nodeUrl 纯空白', { ...profile, nodeUrl: '   ' }],
    ['operator 空串', { ...profile, operator: '' }],
  ])('%s ⇒ null（残缺会话不当成可用目标）', (_case, broken) => {
    readAwbSessionCredentials.mockReturnValue(broken);
    expect(resolveLogUploadTarget()).toBeNull();
  });
});
