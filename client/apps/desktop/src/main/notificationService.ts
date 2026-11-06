/**
 * notificationService — 会话终态桌面通知（CC Agent session 完成 / 待回复提醒）
 * ---------------------------------------------------------------------------
 * 主进程层。提供单一 IPC handler `notification:show-session-event`：
 *   - 桌面通道只出角落 Q 版 Beatrice，不再发系统 Notification toast。
 *   - 点角色后把窗口拉到前台，并通过 `notification:focus-session` 把 sessionId
 *     广播给 renderer，由 renderer 路由跳转。
 *   - 飞书通道:payload.channels.feishu === true 时,额外通过 feishuIm
 *     给当前 bot owner 私聊发一条 markdown 文本(复用 scheduler-host/notifier
 *     的同源 API,不新增通道机制)。
 *
 * 通知偏好仍由 renderer 的 localStorage 持久化。普通会话在 renderer gate 后通过
 * payload.channels 分发；scheduler 从 main 直接发桌面通知，因此 renderer 会把
 * `notifications.chibiMode` 轻量同步到 main。飞书仍只按调用方 channels 分发，
 * 且额外要求 ownerOpenId 存在（TOFU 绑定前不发，只 warn）。
 */

import { app, BrowserWindow, ipcMain } from 'electron';
import type { FeishuIM } from '@cindy/im';

import { markSessionNeedsAttention } from './appBadgeService';
import { isFocusedAppContentWindow } from './windowFocusClassifier';
import { getMobileNotifyGeneration, sendMobileSessionNotify } from './device-link';
import { latestMessageText } from './localDb/latestMessageText';
import { isSessionNotificationsMutedSync } from './localDb/sessionFlagRegistry';
import { drainPersistQueue } from './messagePersistBroadcaster';
import { createLogger } from './logger';
import { closeSessionChibiToast, showSessionChibiToast } from './sessionChibiToast';
import {
  getSessionExternalNotificationText,
  getSessionNotificationBody,
  getSessionNotificationUntitled,
  type SessionEventKind,
} from './sessionNotificationCopy';

export type { SessionEventKind } from './sessionNotificationCopy';

export type ChibiNotifyMode = 'always' | 'unfocused' | 'off';

const log = createLogger('notificationService');
let chibiNotifyMode: ChibiNotifyMode = 'always';

export function isChibiNotifyMode(value: unknown): value is ChibiNotifyMode {
  return value === 'always' || value === 'unfocused' || value === 'off';
}

export function getChibiNotifyMode(): ChibiNotifyMode {
  return chibiNotifyMode;
}

export function getChibiToastEnabled(): boolean {
  return chibiNotifyMode !== 'off';
}

/** 角落角色未关闭时，桌面通道就要走。 */
export function shouldDispatchDesktopSessionEvent(): boolean {
  return chibiNotifyMode !== 'off';
}

/**
 * kind:
 *   - 'done'        — agent 真完成了一轮，没有待回复事项
 *   - 'error'       — agent 本轮以报错结束
 *   - 'needs-reply' — agent 抛出 ask-user / permission / plan-review，等用户处理
 */
interface ShowSessionEventPayload {
  sessionId: string;
  title: string;
  kind: SessionEventKind;
  /**
   * 渠道偏好。renderer 侧 gate 后填入,缺省时按"仅桌面"兼容,防御漏传——
   * 当前唯一 invoke 调用方 CCAgentSidebarUpper.tsx 总是显式传 channels,
   * 这层 default 仅为新增调用方留兜底。
   * mobile 通道没有桌面侧开关:是否收到由手机端自行注册/注销推送 token 决定,
   * 发送侧的防打扰(远程正在看该会话 / 短窗去重)在 device-link 模块内收口。
   */
  channels?: { desktop?: boolean; feishu?: boolean; mobile?: boolean };
}

export interface WindowPlacement {
  fullscreen: boolean;
  maximized: boolean;
  bounds: { x: number; y: number; width: number; height: number };
}

export function isBeatriceInForeground(getWindow?: () => BrowserWindow | null): boolean {
  const host = getWindow?.();
  if (host && !host.isDestroyed() && host.isFocused()) return true;
  return BrowserWindow.getAllWindows().some((win) => isFocusedAppContentWindow(win));
}

export function snapshotWindowPlacement(win: BrowserWindow): WindowPlacement {
  const fullscreen = win.isFullScreen() || Boolean(win.isSimpleFullScreen?.());
  return {
    fullscreen,
    maximized: !fullscreen && win.isMaximized(),
    bounds: { ...win.getBounds() },
  };
}

export function restoreWindowPlacement(win: BrowserWindow, placement: WindowPlacement): void {
  if (win.isMinimized()) win.restore();
  if (placement.fullscreen) {
    if (!win.isFullScreen()) win.setFullScreen(true);
    return;
  }
  if (win.isFullScreen()) win.setFullScreen(false);
  if (placement.maximized) {
    if (!win.isMaximized()) win.maximize();
    return;
  }
  if (win.isMaximized()) win.unmaximize();
  win.setBounds(placement.bounds);
}

function bringWindowForward(win: BrowserWindow): void {
  if (!win.isVisible()) win.show();
  if (process.platform === 'win32') {
    app.focus();
    win.moveTop();
  }
  win.focus();
  if (process.platform === 'darwin') app.focus({ steal: true });
}

/**
 * 把窗口拉到前台并广播 sessionId 给 renderer 路由跳转。
 * 全屏 / 最大化 / 普通窗口位置按弹出角色时记下的 placement 还原，
 * 不用 setAlwaysOnTop，避免 Windows 把全屏打回普通窗。
 */
function focusWindow(
  getWindow: () => BrowserWindow | null,
  sessionId: string,
  placement: WindowPlacement | null,
): void {
  const win = getWindow();
  if (!win) return;
  if (placement) restoreWindowPlacement(win, placement);
  else if (win.isMinimized()) win.restore();
  bringWindowForward(win);
  if (sessionId) win.webContents.send('notification:focus-session', sessionId);
}

/**
 * 从 main 内其它模块发送与会话通知同语义的桌面 toast。
 * Scheduler 运行在 main，必须直接调用此入口；`webContents.send` 同名 IPC 只会
 * 发给 renderer，不会命中 main 的 `ipcMain.handle`。
 */
export function showDesktopSessionEvent(
  getWindow: () => BrowserWindow | null,
  payload: Pick<ShowSessionEventPayload, 'sessionId' | 'title' | 'kind'>,
): void {
  const { sessionId, title, kind } = payload;
  if (sessionId) markSessionNeedsAttention(sessionId);
  // 「消息免打扰」任务不再走外向提醒通道（系统 toast / 灵动岛 / 手机 / 飞书）；
  // 未读与角标已在上一行照常记账，任务内的提醒不受影响。
  if (isSessionNotificationsMutedSync(sessionId)) return;
  const safeTitle = title?.trim() || sessionId.slice(0, 8) || getSessionNotificationUntitled();
  if (chibiNotifyMode === 'off') return;
  if (chibiNotifyMode === 'unfocused' && isBeatriceInForeground(getWindow)) return;
  const host = getWindow();
  const placement = host && !host.isDestroyed() ? snapshotWindowPlacement(host) : null;
  const activate = () => focusWindow(getWindow, sessionId, placement);
  try {
    showSessionChibiToast({
      title: safeTitle,
      body: getSessionNotificationBody(kind),
      kind,
      getWindow,
      onActivate: activate,
    });
  } catch (error) {
    log.warn('[notification] session chibi toast failed', error);
  }
}

export interface NotificationServiceDeps {
  getWindow: () => BrowserWindow | null;
  /**
   * 飞书 IM 实例,用于飞书通道发消息。来源与 scheduler-host/notifier.ts 相同
   * (main/im 模块单例),保证 owner openId 与卡片回执等行为一致。
   */
  feishuIm: FeishuIM;
}

export function initNotificationService(deps: NotificationServiceDeps): void {
  const { getWindow, feishuIm } = deps;
  app.on('before-quit', () => {
    closeSessionChibiToast();
  });

  ipcMain.handle('notification:set-chibi-mode', (_event, mode: unknown) => {
    if (!isChibiNotifyMode(mode)) {
      throw new TypeError('notification chibi mode must be always, unfocused, or off');
    }
    chibiNotifyMode = mode;
    return { ok: true as const };
  });

  ipcMain.handle(
    'notification:show-session-event',
    async (_event, payload: ShowSessionEventPayload): Promise<void> => {
      // renderer payload 不可信:mobile 通道会把 title/kind 送出本机(经 relay/APNs),
      // main 必须做运行时形状校验,TS 类型不算(electron-security 规则)。正文摘要
      // 不来自 renderer(main 侧读库),relay 有 per-user 频控、main 侧另有 5s
      // 去重与「被远程观看则不推」收口。
      assertValidSessionEventPayload(payload);
      const { sessionId, title, kind, channels } = payload;
      // 兜底：title 为空（极早期 session 还没生成标题）也别炸，用 sessionId 前 8 位顶上。
      const safeTitle = title?.trim() || sessionId.slice(0, 8);

      // channels 缺省/未传 → 默认仅桌面 (防御漏传,见 ShowSessionEventPayload 注释)。
      const wantDesktop = channels?.desktop ?? true;
      const wantFeishu = channels?.feishu === true;
      // 「消息免打扰」任务不再走任何外向提醒通道（系统 toast / 手机 / 飞书）；
      // 未读与角标照常记账，任务内的提醒不受影响。
      if (isSessionNotificationsMutedSync(sessionId)) {
        markSessionNeedsAttention(sessionId);
        return;
      }

      if (wantDesktop) {
        showDesktopSessionEvent(getWindow, { sessionId, title: safeTitle, kind });
      } else {
        // Dock/taskbar 角标独立于外发通道；即便只开飞书或两个通知开关都关闭，
        // session 进入终态后仍要在 Beatrice 内标记为需要关注。
        markSessionNeedsAttention(sessionId);
      }

      if (channels?.mobile === true) {
        // fire-and-forget;离线 / 老 relay / 正被远程观看 / 短窗重复时静默跳过。
        // 整段放进独立 async 块不 await:persist 队列是全会话共享且无超时的,
        // 在这里同步等它会让别的会话的慢写入拖延本次飞书分支;半死 socket 的
        // ws.send 同步 throw 也一并落到 catch,不 reject 整个 invoke。
        // 代次在 await 之前捕获:等待期间发生登出/换号,发送侧按代次不一致丢弃,
        // 旧账号的会话标题不会经新账号的链路推出去。
        const generation = getMobileNotifyGeneration();
        void (async () => {
          // 体验优先(2026-07 产品决策):正文带该会话最近一条 assistant 内容,
          // 用户不打开 App 也能看到结果/提问。error 终态没有可靠的错误正文来源,
          // 回退终态短文案。先 drain 持久化队列:turn-done 时本轮 assistant 块
          // 可能仍在 writeChain 里,立刻读库会拿到上一轮文本(与摘要生成同口径)。
          const detail =
            kind === 'error'
              ? undefined
              : await drainPersistQueue()
                  .then(() => latestMessageText(sessionId, 'assistant'))
                  .catch(() => '');
          sendMobileSessionNotify({
            sessionId,
            title: safeTitle,
            kind,
            generation,
            ...(detail ? { detail } : {}),
          });
        })().catch((err) => {
          log.warn('[notification] mobile push failed (non-fatal)', err);
        });
      }

      if (wantFeishu) {
        await sendFeishuMessage(feishuIm, safeTitle, kind);
      }
    },
  );
}

const SESSION_EVENT_KINDS: ReadonlySet<string> = new Set(['done', 'error', 'needs-reply']);
const SESSION_ID_MAX_LENGTH = 256;
const SESSION_TITLE_MAX_LENGTH = 1024;

/** show-session-event 的运行时校验:非法直接抛(invoke reject),不进任何通知通道。 */
function assertValidSessionEventPayload(
  payload: unknown,
): asserts payload is ShowSessionEventPayload {
  const p = payload as Partial<ShowSessionEventPayload> | null;
  if (
    !p ||
    typeof p !== 'object' ||
    typeof p.sessionId !== 'string' ||
    p.sessionId.length === 0 ||
    p.sessionId.length > SESSION_ID_MAX_LENGTH ||
    typeof p.title !== 'string' ||
    p.title.length > SESSION_TITLE_MAX_LENGTH ||
    typeof p.kind !== 'string' ||
    !SESSION_EVENT_KINDS.has(p.kind) ||
    (p.channels !== undefined && (typeof p.channels !== 'object' || p.channels === null))
  ) {
    throw new TypeError('invalid session event payload');
  }
}

/**
 * 飞书私聊分支 — 给当前 bot owner 发一条 markdown 文本。
 *
 * ownerOpenId 由 ownerGuard 在用户首次私聊 bot 时 TOFU 记录;未绑定就跳过 + warn
 * (设置里开了开关但还没绑 bot 的边界状态)。整体不能 throw — 通知失败不能影响
 * 桌面通道的展示和上层调用方。
 */
async function sendFeishuMessage(
  feishuIm: FeishuIM,
  safeTitle: string,
  kind: SessionEventKind,
): Promise<void> {
  const ownerOpenId = feishuIm.getOwnerOpenId();
  if (!ownerOpenId) {
    log.warn('[notification] feishu skipped: no bot owner bound (user must DM the bot once)');
    return;
  }
  try {
    await feishuIm.sendMarkdownText(
      ownerOpenId,
      getSessionExternalNotificationText(safeTitle, kind),
    );
  } catch (err) {
    // 飞书 SDK 包了一层 axios; 400 等业务错误的真正 message 在 response.data 里,
    // 显式拆出来 log。与 scheduler-host/notifier.ts 的 catch 写法对齐。
    const r = (err as { response?: { data?: unknown; status?: number } }).response;
    log.warn(
      `[notification] feishu sendMarkdownText failed status=${r?.status ?? 'n/a'} body=${JSON.stringify(r?.data ?? null)} target=...${ownerOpenId.slice(-8)}`,
    );
  }
}
