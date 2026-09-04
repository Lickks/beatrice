/**
 * AWB variant of Codex session glue — 对标 awb-cc.ts 的 openAwbCcQueryFactory,
 * 但适配的协议形状不同 (见下方"与 awb-cc.ts 的结构性差异")。
 *
 * Claude 的远端路径 (awb-cc.ts) 桥接的是 cc-mgr 自造的高层协议:
 * `remoteCcQueryFactory` 拿到完整 `startParams` (含 cwd / mcpServers / env),
 * 在发去 daemon 前当场改写。Codex 走官方 app-server 协议, host 钩子只有
 * `getRemoteCodexTransport(remoteHostId): Transport` —— 字节级、无 per-session
 * 上下文 (契约 §5, 见 awb-codex-transport.ts 头部注释)。`opts.workingDir` /
 * `ThreadStartParams.cwd` 由 maker-core 逐字透传 (`agents/codex/index.ts` 里
 * `cwd: opts.workingDir` 出现十余处, 没有改写点), 所以 AWB 下 `opts.workingDir`
 * 必须在调 `codexAgent.startSession()` 之前就已经是 Server 真实路径 —— 这正是
 * `resolveAwbWorkspacePath` 要 export 给 E/F 用的原因(契约 §5)。
 *
 * 本文件因此定位为**可复用的准备函数集合**,给将来接线 `codexAgent.startSession()`
 * 调用点(不在本组 scope)用,而不是像 awb-cc.ts 那样自己说完整协议。
 */

import {
  BEATRICE_HELPER_BUNDLE_PATH,
  BEATRICE_HELPER_NODE_BIN,
  BEATRICE_PROXY_BUNDLE_PATH,
  BEATRICE_PROXY_NODE_BIN,
  BEATRICE_SSH_BUNDLE_PATH,
  BEATRICE_SSH_MCP_SERVER,
  BEATRICE_SSH_NODE_BIN,
  PROXIED_DESKTOP_CAPABILITIES,
  requireAwbClient,
  resolveAwbWorkspacePath,
} from './awb-cc.js';
import { BEATRICE_ISSUE_MCP_SERVER, BEATRICE_MEMORY_MCP_SERVER } from '@cindy/maker-cc-manager';
import { isDesktopMcpProxyEnabled } from '../mcp-integrations/desktopMcpProxy.js';
import { createLogger } from '../logger.js';

const log = createLogger('maker-host/codex-cc');

/**
 * Fallback codex shim path on the AWB Server container (契约 §1 的 managed
 * standalone install 布局)。`agent_capabilities` 探不到时才落这个默认值。
 */
const DEFAULT_CODEX_BIN = '/opt/awb/codex/packages/standalone/current/codex';

/**
 * codex 专属敏感 env key 黑名单 —— awb-cc.ts 的 SENSITIVE_ENV_KEYS 是 Anthropic
 * 专属 (ANTHROPIC_* / CLAUDE_CODE_*), 不适用于 codex。codex 的 `StartSessionOptions`
 * 今天没有通用 `env` 透传字段 (远端路径 `env`/`extraArgs` 不参与, 见
 * `agents/codex/index.ts:2582` 附近注释), 这份黑名单为将来任何携带 env 形状数据
 * 的调用点 (例如 vendorOptions 里塞了 env 覆盖) 提供统一的过滤口径,避免桌面/
 * 网关侧的 OpenAI 凭证被透传进 AWB 会话。
 */
export const CODEX_SENSITIVE_ENV_KEYS = new Set([
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_ORG_ID',
  'OPENAI_PROJECT_ID',
  'CODEX_HOME',
  'CODEX_API_KEY',
]);

/** Strip codex-sensitive keys from a caller-supplied env-shaped record. */
export function stripSensitiveCodexEnv(env: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (CODEX_SENSITIVE_ENV_KEYS.has(key)) continue;
    out[key] = value;
  }
  return out;
}

/**
 * Resolve the `codex` binary path on the AWB Server (契约 §4:
 * `agent_capabilities({agent:'codex'})` → `codex_bin`, C 组提供)。
 *
 * 与 Claude 的 `claude_bin` 用途不同: codex app-server 是常驻 daemon, 协议里没有
 * "告诉已跑起来的进程换个二进制"这回事, 这个值目前没有 wire-level 消费点 ——
 * 调用它主要是**就绪校验**: RPC 拿不到就说明该 operator 的 codex 还没装好,
 * 在建 transport 前就能给出明确、可观察的错误, 而不是让连接静默卡在握手阶段。
 */
export async function resolveAwbCodexBin(): Promise<string> {
  const c = requireAwbClient();
  try {
    const caps = await c.rpc<{ engine?: string; codex_bin?: string }>('agent_capabilities', {
      agent: 'codex',
    });
    if (typeof caps?.codex_bin === 'string' && caps.codex_bin.trim()) {
      return caps.codex_bin.trim();
    }
  } catch (err) {
    log.debug('awb agent_capabilities codex_bin lookup failed (using default)', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return DEFAULT_CODEX_BIN;
}

/**
 * AWB-backed codex 会话的出口 proxy 就绪状态(契约 §4.5/决策 3: proxy 起在
 * Server、per operator 一份, 桌面不持有、不拼 `-c` 参数, 只需要知道它活不活)。
 *
 * 复用 `agent_capabilities({agent:'codex'})` 这同一条 RPC (已经为 codex_bin 建了
 * 调用), 读一个 optional 的 `codex_proxy_active` 字段——字段名是按契约 §6「新增
 * RPC 字段一律 optional」猜的, C 组落地时如果用了别的名字, 这里要跟着改。
 * RPC 失败 / 字段缺失一律当 false(fail-closed: 宁可少报"活着", 不要让请求悄悄
 * 走一个其实没起来的 proxy)。
 */
export async function resolveAwbCodexProxyActive(): Promise<boolean> {
  const c = requireAwbClient();
  try {
    const caps = await c.rpc<{ codex_proxy_active?: boolean }>('agent_capabilities', {
      agent: 'codex',
    });
    return caps?.codex_proxy_active === true;
  } catch (err) {
    log.debug('awb agent_capabilities codex_proxy_active lookup failed (defaulting to false)', {
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/** codex 的 per-thread MCP server 描述(TOML `[mcp_servers.<name>]` 形状,无 `type` 判别字段)。 */
export interface AwbCodexMcpServerDescriptor {
  command: string;
  args: string[];
}

/**
 * beatrice_* MCP 描述整段复用 awb-cc.ts 的 bundle 常量与能力开关判据
 * (`isDesktopMcpProxyEnabled` / `PROXIED_DESKTOP_CAPABILITIES`) —— MCP 是通用协议,
 * 这里只是把同一组 server 换成 codex 的 `{command,args}` 形状 (Claude 那份多一层
 * `type:'stdio'` 判别字段, codex 的 `mcp_servers.*` 段本来就只支持 stdio)。
 *
 * 与 Claude 路径的已知差距: awb-cc.ts 的 beatrice_ssh 注入带 `--session <sessionId>`
 * (见 openAwbCcQueryFactory), 让 ssh_* 工具能默认这个会话已绑定的主机/目录。
 * codex 侧目前没有 per-thread 上下文可用的注入点 (同上头部注释), 所以这里的
 * beatrice_ssh **不带 --session** —— 模型需要显式把 host/cwd 传给 ssh_* 工具。
 * 等 codex 协议侧长出 per-thread 挂载点后再补上这个参数。
 */
export function buildAwbCodexMcpServersConfig(opts: {
  sessionId: string;
  workingDir: string;
  makerMemoryEnabled?: boolean;
}): Record<string, AwbCodexMcpServerDescriptor> {
  const out: Record<string, AwbCodexMcpServerDescriptor> = {
    [BEATRICE_SSH_MCP_SERVER]: {
      command: BEATRICE_SSH_NODE_BIN,
      args: [BEATRICE_SSH_BUNDLE_PATH],
    },
    [BEATRICE_ISSUE_MCP_SERVER]: {
      command: BEATRICE_HELPER_NODE_BIN,
      args: [BEATRICE_HELPER_BUNDLE_PATH],
    },
  };
  for (const capability of PROXIED_DESKTOP_CAPABILITIES) {
    if (capability === BEATRICE_MEMORY_MCP_SERVER && opts.makerMemoryEnabled !== true) continue;
    if (!isDesktopMcpProxyEnabled(capability, { sessionId: opts.sessionId, workingDir: opts.workingDir })) {
      continue;
    }
    out[capability] = {
      command: BEATRICE_PROXY_NODE_BIN,
      args: [BEATRICE_PROXY_BUNDLE_PATH, '--server', capability],
    };
  }
  return out;
}

/** Resolved AWB context a Codex session needs before it can talk to the Server daemon. */
export interface AwbCodexSessionContext {
  /** Server 上的真实工作区路径 (由 `resolveAwbWorkspacePath` 解出)。 */
  realCwd: string;
  /** Server 上的 codex 二进制路径 (就绪校验用, 见 resolveAwbCodexBin 注释)。 */
  codexBin: string;
  /** beatrice_* MCP server 描述 (待接线, 见文件头注释)。 */
  mcpServers: Record<string, AwbCodexMcpServerDescriptor>;
}

/**
 * openAwbCodexSession — 对标 awb-cc.ts 的 openAwbCcQueryFactory, 但只做"准备"不
 * 说协议 (原因见文件头)。调用方(未来接线 codexAgent.startSession() 的那一层)
 * 应该:
 *   1. 用 `realCwd` 作为 `StartSessionOptions.workingDir` 传给 codexAgent
 *   2. 用 `codexBin` 做就绪校验(拿不到就在建 transport 前 fail-loud)
 *   3. 把 `mcpServers` 合并进 codex 的 `config.mcp_servers` 覆盖 (待协议侧
 *      验证 thread/start.config 是否接受这个路径, 契约 §6 的"前置验证"范畴)
 */
export async function openAwbCodexSession(opts: {
  sessionId: string;
  cwd: string | undefined;
  makerMemoryEnabled?: boolean;
}): Promise<AwbCodexSessionContext> {
  const [realCwd, codexBin] = await Promise.all([
    resolveAwbWorkspacePath(opts.cwd),
    resolveAwbCodexBin(),
  ]);
  const mcpServers = buildAwbCodexMcpServersConfig({
    sessionId: opts.sessionId,
    workingDir: opts.cwd ?? '',
    makerMemoryEnabled: opts.makerMemoryEnabled,
  });
  log.info('awb codex session prepared', {
    sessionId: opts.sessionId,
    realCwd,
    codexBin,
    mcpServerNames: Object.keys(mcpServers),
  });
  return { realCwd, codexBin, mcpServers };
}
