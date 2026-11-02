/**
 * Report one product turn's model usage to AWB Server for admin accounting.
 *
 * Chat no longer goes through Server turn_start (cc-mgr path). Desktop must
 * push usage after each claude-code done so admin_operator_usage has data.
 */

import { claudeResumeSessionId } from '../../shared/awbProfile.js';
import { createLogger } from '../logger.js';
import { createAwbNodeClient } from './controlPlane.js';
import { readAwbSessionCredentials } from './store.js';

const log = createLogger('awb/usageReport');

export type AwbUsageReportPayload = {
  desktopSessionId: string;
  /**
   * 会话的 resume 标识:Claude 是 SDK session uuid,codex 是 app-server threadId。
   * 不收 `awb:sess_*` 绑定标记。Server 按会话行的 engine 归一化后写 resume_id。
   */
  sdkSessionId?: string | null;
  /**
   * AWB Server session id (`sess_*`)。A2 之后 Server 以 `session_id` 为唯一鉴权
   * 关联(title 扫描已删),缺了整轮记账被拒 —— 调用方能拿到绑定就必须带上;
   * 省略时入口从绑定链路解析(`resolveAwbSessionIdForReport`),两引擎同一口径。
   */
  awbSessionId?: string | null;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  totalCostUsd?: number | null;
  model?: string | null;
  /** 同一轮拆出的多条模型行共用的标记, Server 按它去重数轮次。 */
  turnGroup?: string | null;
};

/** 429 / 网络抖动的补报间隔 (上报是 fire-and-forget, 丢了就再也补不回来)。 */
const RETRY_DELAY_MS = 5_000;

/**
 * True only for a real engine session id we can store as resume_id。过滤的是
 * AWB 会话桥自己的占位与绑定标记(`awb:` / `resume_` / `usage:` / `<pending>`),
 * 两个引擎共用 —— 与服务端 `awb_common/resume_id.py` 同一份口径。
 */
export function isReportableClaudeSessionId(value: unknown): value is string {
  return claudeResumeSessionId(value) !== undefined;
}

/**
 * 只认真正的 Server 会话号:非 `sess_` 前缀(空串、绑定标记原文、uuid)一律
 * 视为没有会话号 —— Server 端 `sess_` 是 sessions 表的 id 形状,别的东西传
 * 上去也只是被拒。
 */
export function isAwbSessionId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().startsWith('sess_');
}

/**
 * 把一个 desktop session 解析成它绑定的 AWB Server 会话号(`sess_*`)。
 *
 * Claude 与 Codex 共用这一个函数 —— 两个引擎的桌面会话落的是同一张绑定表
 * (进程内 sessionMap → 内存 `awb:` 标记 → 本地 DB `awb:<sess_*>`),不存在
 * 引擎差异。`known.live` 让调用方把手上现成的 live 绑定传进来,省一次 DB 读。
 *
 * 纯读取,不发 RPC、不写库、不建新 Server 会话 —— 上报本身不该有这些副作用:
 * 建新会话会把这一轮用量记到一个凭空多出来的会话上;而对 Codex 写库会把
 * `sessions.sdkSessionId` 这一列覆盖成 `awb:` 绑定标记,正好顶掉冷启动 resume
 * 依赖的 threadId,拿"修记账"的名义把会话续不上的锅埋下去。真正的可靠性由
 * `readAwbSessionIdBinding` 的 sessionMap 优先读法保证(见该函数注释)。
 *
 * 拿不到绑定返回 null:**不编造**。调用方(上报入口)对 null 记 warn 指明
 * 「缺 sess 绑定」,让现场可查;是否仍发送由入口的语义决定。
 */
export async function resolveAwbSessionIdForReport(
  desktopSessionId: string,
  known?: { live?: string | null; db?: string | null },
): Promise<string | null> {
  const { readAwbSessionIdBinding } = await import('./chatTransport.js');
  return readAwbSessionIdBinding(desktopSessionId, known);
}

/** 本进程里已经登记过的 `sess_* + 引擎会话号`,不反复登记。 */
const boundEngineSessions = new Set<string>();

async function ensureUsageBound(
  desktopSessionId: string,
  awbSessionId: string,
  engineSessionId: string,
): Promise<void> {
  const key = `${awbSessionId}\0${engineSessionId}`;
  if (boundEngineSessions.has(key)) return;
  try {
    await createAwbNodeClient().rpc('usage_bind', {
      session_id: awbSessionId,
      engine_session_id: engineSessionId,
    });
    boundEngineSessions.add(key);
    log.info('awb usage_bind ok', { sessionId: desktopSessionId, awbSessionId, engineSessionId });
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    log.warn('awb usage_bind failed', {
      sessionId: desktopSessionId,
      awbSessionId,
      code,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * 把引擎会话号(Claude CLI session uuid / Codex threadId)登记到 Server 会话上。
 *
 * 登记过的会话由 Server 从引擎自己的调用记录记账:桌面关着、重启、断网,goal 这类
 * 一跑几小时的长轮,用量都照样按调用入账;这条会话的 `usage_report` 只同步 resume
 * 标识、不再计 token。两个引擎同一个入口。Fire-and-forget,不抛。
 */
export function bindAwbUsageSession(desktopSessionId: string, engineSessionId: unknown): void {
  if (!isReportableClaudeSessionId(engineSessionId)) return;
  const esid = engineSessionId.trim();
  void (async () => {
    try {
      if (!readAwbSessionCredentials()) return;
      const awbSessionId = await resolveAwbSessionIdForReport(desktopSessionId);
      if (isAwbSessionId(awbSessionId)) await ensureUsageBound(desktopSessionId, awbSessionId, esid);
    } catch {
      /* 登记失败不影响对话;本轮结束上报前还会再登记一次 */
    }
  })();
}

/**
 * Fire-and-forget. Never throws to callers.
 * Skips empty reports (all zeros / no cost).
 */
export function reportAwbTurnUsage(payload: AwbUsageReportPayload): void {
  void (async () => {
    try {
      const credentials = readAwbSessionCredentials();
      if (!credentials) return;

      const input = Math.max(0, Math.floor(Number(payload.inputTokens) || 0));
      const output = Math.max(0, Math.floor(Number(payload.outputTokens) || 0));
      const cacheRead = Math.max(0, Math.floor(Number(payload.cacheReadTokens) || 0));
      const cacheCreate = Math.max(0, Math.floor(Number(payload.cacheCreationTokens) || 0));
      const cost =
        typeof payload.totalCostUsd === 'number' && Number.isFinite(payload.totalCostUsd)
          ? payload.totalCostUsd
          : null;

      if (input === 0 && output === 0 && cacheRead === 0 && cacheCreate === 0 && cost == null) {
        return;
      }

      const sdkSessionId = isReportableClaudeSessionId(payload.sdkSessionId)
        ? payload.sdkSessionId.trim()
        : undefined;
      // A2:session_id 必报。调用方带了就校验后用;没带(或带的不是 sess_*)从
      // 绑定链路解析 —— 存量绑定在本地 DB 里,升级后照常可用。两引擎走同一段,
      // 这里没有也不允许有 engine 分支。仍解析不出时**不静默丢**:记账照发,
      // warn 指明缺绑定,现场按 sessionId 即可定位。
      let awbSessionId = isAwbSessionId(payload.awbSessionId)
        ? payload.awbSessionId.trim()
        : undefined;
      if (!awbSessionId) {
        const resolved = await resolveAwbSessionIdForReport(payload.desktopSessionId, {
          live: payload.sdkSessionId ?? null,
        });
        awbSessionId = isAwbSessionId(resolved) ? resolved : undefined;
        if (!awbSessionId) {
          log.warn('awb usage_report missing sess binding; server will reject this turn', {
            desktopSessionId: payload.desktopSessionId,
          });
        }
      }

      // 先登记再上报(必须等登记完):升级前开的会话在这里第一次登记,登记之后这一轮
      // 由 Server 按调用记账、这份上报只同步 resume;顺序反了这一轮会被记两份。
      if (awbSessionId && sdkSessionId) {
        await ensureUsageBound(payload.desktopSessionId, awbSessionId, sdkSessionId);
      }

      const params = {
        desktop_session_id: payload.desktopSessionId,
        session_id: awbSessionId,
        sdk_session_id: sdkSessionId,
        resume_id: sdkSessionId,
        model: payload.model || undefined,
        turn_group: payload.turnGroup || undefined,
        total_cost_usd: cost ?? undefined,
        usage: {
          input_tokens: input,
          output_tokens: output,
          cache_read_input_tokens: cacheRead,
          cache_creation_input_tokens: cacheCreate,
        },
      };
      // 上报跟文件浏览 / git 状态共用节点的通用限流桶, 忙时会被 429 打回。
      // 之前打回就直接丢, 用量对不上账; 补报一次吃掉突发。
      for (let attempt = 0; ; attempt += 1) {
        try {
          const res = await createAwbNodeClient().rpc<{
            recorded?: boolean;
            reason?: string;
          }>('usage_report', params);
          // info 级: 用户反馈「用量没统计」时, 默认日志里就要能看出这一轮报没报。
          // Server 的返回也要记:`recorded:false / reason:server_metered` 表示这一份
          // 不计 token、由节点读引擎调用记录入账。只记「上报成功」会在节点没记上时
          // 给出完全错误的印象——账两头都没落,日志里却一片 ok。
          log.info('awb usage_report ok', {
            sessionId: payload.desktopSessionId,
            sdkSessionId,
            awbSessionId,
            input,
            output,
            cost,
            model: payload.model,
            turnGroup: payload.turnGroup,
            recorded: res?.recorded !== false,
            reason: res?.reason,
          });
          return;
        } catch (err) {
          if (attempt >= 1) {
            log.warn('awb usage_report failed', {
              sessionId: payload.desktopSessionId,
              model: payload.model,
              error: err instanceof Error ? err.message : String(err),
            });
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
        }
      }
    } catch (err) {
      log.warn('awb usage_report failed', {
        sessionId: payload.desktopSessionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  })();
}
