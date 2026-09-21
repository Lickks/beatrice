/**
 * sessionChibiToastReuse.test.ts — E11a chibi toast 单窗口复用。
 *
 * 判据（冻结决策）：
 *   1. 两次 toast 只构造一次 BrowserWindow（壳只 load 一次）；
 *   2. 静态音频资源每类最多读盘一次（base64 缓存）；
 *   3. 展示结束只 hide 不 destroy；destroy 仅发生在退出路径（closeSessionChibiToast）。
 */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  windows: [] as Array<{
    loadURL: ReturnType<typeof vi.fn>;
    showInactive: ReturnType<typeof vi.fn>;
    hide: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
    setBounds: ReturnType<typeof vi.fn>;
    isDestroyed: ReturnType<typeof vi.fn>;
    on: ReturnType<typeof vi.fn>;
    once: ReturnType<typeof vi.fn>;
    webContents: {
      setWindowOpenHandler: ReturnType<typeof vi.fn>;
      on: ReturnType<typeof vi.fn>;
      executeJavaScript: ReturnType<typeof vi.fn>;
    };
  }>,
  soundReads: [] as string[],
}));

vi.mock('electron', () => {
  class FakeBrowserWindow {
    loadURL = vi.fn(async () => undefined);
    showInactive = vi.fn();
    hide = vi.fn();
    destroy = vi.fn();
    setBounds = vi.fn();
    isDestroyed = vi.fn(() => false);
    setAlwaysOnTop = vi.fn();
    setVisibleOnAllWorkspaces = vi.fn();
    setIgnoreMouseEvents = vi.fn();
    setMenu = vi.fn();
    on = vi.fn();
    once = vi.fn();
    webContents = {
      setWindowOpenHandler: vi.fn(),
      on: vi.fn(),
      executeJavaScript: vi.fn(async () => undefined),
    };
    constructor() {
      h.windows.push(this as unknown as (typeof h.windows)[number]);
    }
  }
  return {
    BrowserWindow: FakeBrowserWindow,
    app: { getAppPath: () => 'D:\\fake\\app', on: vi.fn() },
    screen: {
      getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }),
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }),
    },
  };
});

vi.mock('node:fs', () => ({
  default: {
    existsSync: () => true,
    readFileSync: (filePath: unknown) => {
      h.soundReads.push(String(filePath));
      return Buffer.from('mp3-bytes');
    },
  },
  existsSync: () => true,
  readFileSync: (filePath: unknown) => {
    h.soundReads.push(String(filePath));
    return Buffer.from('mp3-bytes');
  },
}));

vi.mock('../logger', () => ({ createLogger: () => ({ warn: vi.fn() }) }));

vi.mock('../assets/chibiVisualAssets', () => ({
  getChibiVisualDataUri: (kind: string) => `data:image/png;base64,${kind}`,
}));

import { __testing, closeSessionChibiToast, showSessionChibiToast } from '../sessionChibiToast';

function show(kind: 'done' | 'error' | 'needs-reply', onActivate: () => void = () => undefined) {
  showSessionChibiToast({
    title: `t-${kind}`,
    body: 'body',
    kind,
    getWindow: () => null,
    onActivate,
  });
}

/** 让 loadURL → executeJavaScript → showInactive 的微任务链收敛。 */
async function settlePresentation(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);
  }
}

beforeEach(() => {
  h.windows.length = 0;
  h.soundReads.length = 0;
  __testing.resetForTest();
  vi.useFakeTimers();
});

afterEach(() => {
  closeSessionChibiToast();
  __testing.resetForTest();
  vi.useRealTimers();
});

describe('session chibi toast window reuse (E11a)', () => {
  it('constructs the toast window once for two consecutive toasts', async () => {
    show('done');
    await settlePresentation();
    show('done');
    await settlePresentation();

    expect(h.windows).toHaveLength(1);
    expect(h.windows[0].loadURL).toHaveBeenCalledTimes(1);
  });

  it('reads the same sound file from disk at most once', async () => {
    show('done');
    await settlePresentation();
    show('done');
    await settlePresentation();

    const doneSoundReads = h.soundReads.filter((p) => p.includes('gem-collect.mp3'));
    expect(doneSoundReads).toHaveLength(1);
  });

  it('caches each sound kind independently with one disk read per kind', async () => {
    show('done');
    await settlePresentation();
    show('error');
    await settlePresentation();
    show('done');
    await settlePresentation();

    expect(h.soundReads.filter((p) => p.includes('gem-collect.mp3'))).toHaveLength(1);
    expect(h.soundReads.filter((p) => p.includes('error-buzz.mp3'))).toHaveLength(1);
  });

  it('hides instead of destroying when the toast finishes displaying', async () => {
    show('done');
    await settlePresentation();
    const win = h.windows[0];

    await vi.advanceTimersByTimeAsync(3800 + 250);

    expect(win.hide).toHaveBeenCalled();
    expect(win.destroy).not.toHaveBeenCalled();
    expect(h.windows).toHaveLength(1);
  });

  it('destroys the window only on the quit path', async () => {
    show('done');
    await settlePresentation();
    const win = h.windows[0];

    closeSessionChibiToast();

    expect(win.destroy).toHaveBeenCalledTimes(1);
    // 退出后再来一条 toast：重新懒创建。
    show('done');
    await settlePresentation();
    expect(h.windows).toHaveLength(2);
  });

  it('keeps the click-to-activate path working on the reused window', async () => {
    const onActivate = vi.fn();
    show('done', onActivate);
    await settlePresentation();
    const win = h.windows[0];

    const titleHandler = win.webContents.on.mock.calls.find(
      ([event]) => event === 'page-title-updated',
    )?.[1] as ((...args: unknown[]) => void) | undefined;
    expect(titleHandler).toBeDefined();
    titleHandler?.({}, 'cindy-chibi-activate');

    expect(onActivate).toHaveBeenCalledTimes(1);
    expect(win.hide).toHaveBeenCalled();
  });
});
