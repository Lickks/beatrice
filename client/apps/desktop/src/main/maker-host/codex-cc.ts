/**
 * AWB variant of Codex session glue — 对标 awb-cc.ts 的 openAwbCcQueryFactory,
 * 但适配的协议形状不同 (见下方"与 awb-cc.ts 的结构性差异")。
 *
 * Claude 的远端路径 (awb-cc.ts) 桥接的是 cc-mgr 自造的高层协议:
 * `remoteCcQueryFactory` 拿到完整 `startParams` (含 cwd / mcpServers / env),
 * 在发去 daemon 前当场改写。Codex 走官方 app-server 协议, transport 钩子
 * `getRemoteCodexTransport(remoteHostId): Transport` 是字节级、拿不到 per-session
 * 上下文, 所以 per-session 的准备工作走另一个钩子 `prepareRemoteCodexSession`
 * (`packages/maker-core/src/agents/base-agent.ts`): CodexAgent.startSession 在
 * thread/start 之前调它一次, 把返回的 `config` 合进 `ThreadStartParams.config`、
 * 把 `developerInstructionsAppend` 并进产品提示词。本文件就是这个钩子的实现。
 *
 * 工作目录不在这里翻: `opts.workingDir` / `ThreadStartParams.cwd` 由 maker-core
 * 逐字透传, 桌面口径 (`awb://` / `ssh://`) → Server 真实路径的翻译统一在
 * awb-codex-transport.ts 的出站帧上做 (那里才是协议边界, 见该文件头部注释)。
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
} from './awb-cc.js';
import { BEATRICE_ISSUE_MCP_SERVER, BEATRICE_MEMORY_MCP_SERVER } from '@cindy/maker-cc-manager';
import { isDesktopMcpProxyEnabled } from '../mcp-integrations/desktopMcpProxy.js';
import { createLogger } from '../logger.js';

const log = createLogger('maker-host/codex-cc');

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
 * AWB-backed codex 会话的出口 proxy 就绪状态(契约 §4.5/决策 3: proxy 起在
 * Server、per operator 一份, 桌面不持有、不拼 `-c` 参数, 只需要知道它活不活)。
 *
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

/**
 * beatrice_* MCP 供给, 产出 codex `ThreadStartParams.config` 的扁平点号键
 * (`mcp_servers.<name>.command` / `.args`) —— 与 capability-routing.ts 的
 * `mcp_servers.<name>.enabled`、codexEnvironment.ts 的 `mcp_servers.<name>.url`
 * 同一种写法。bundle 路径与能力开关判据整段复用 awb-cc.ts
 * (`isDesktopMcpProxyEnabled` / `PROXIED_DESKTOP_CAPABILITIES`), MCP 是通用协议,
 * 两个引擎共用同一批 server (契约 §11)。
 *
 * beatrice_ssh 带 `--session <sessionId>`, 与 awb-cc.ts 逐字一致: bundle 读这个
 * 会话已绑定的 SSH 目标 (下面的 `bindSshSessionTarget` 写入), ssh_* 工具才能默认
 * 本项目的主机与目录, 不必让用户在每条提示里重述机器。
 */
export function buildAwbCodexMcpServersConfig(opts: {
  sessionId: string;
  workingDir: string;
  makerMemoryEnabled?: boolean;
}): Record<string, unknown> {
  const config: Record<string, unknown> = {
    [`mcp_servers.${BEATRICE_SSH_MCP_SERVER}.command`]: BEATRICE_SSH_NODE_BIN,
    [`mcp_servers.${BEATRICE_SSH_MCP_SERVER}.args`]: [
      BEATRICE_SSH_BUNDLE_PATH,
      '--session',
      opts.sessionId,
    ],
    [`mcp_servers.${BEATRICE_ISSUE_MCP_SERVER}.command`]: BEATRICE_HELPER_NODE_BIN,
    [`mcp_servers.${BEATRICE_ISSUE_MCP_SERVER}.args`]: [BEATRICE_HELPER_BUNDLE_PATH],
  };
  for (const capability of PROXIED_DESKTOP_CAPABILITIES) {
    if (capability === BEATRICE_MEMORY_MCP_SERVER && opts.makerMemoryEnabled !== true) continue;
    if (!isDesktopMcpProxyEnabled(capability, { sessionId: opts.sessionId, workingDir: opts.workingDir })) {
      continue;
    }
    config[`mcp_servers.${capability}.command`] = BEATRICE_PROXY_NODE_BIN;
    config[`mcp_servers.${capability}.args`] = [BEATRICE_PROXY_BUNDLE_PATH, '--server', capability];
  }
  return config;
}

/**
 * 把这个会话的 ssh_* 工具指向它所属项目的主机与目录。
 *
 * 与 awb-cc.ts 的同名函数是同一条 RPC、同一份语义 —— 两个引擎的 beatrice_ssh
 * bundle 读的是 Server 上同一张会话绑定表。
 */
async function bindSshSessionTarget(sessionId: string, cwd: string | undefined): Promise<void> {
  if (!cwd?.startsWith('ssh://')) return;
  const rest = cwd.slice('ssh://'.length);
  const slash = rest.indexOf('/');
  const host = slash < 0 ? rest : rest.slice(0, slash);
  const dir = slash < 0 ? '' : rest.slice(slash);
  try {
    await requireAwbClient().rpc('ssh_target_set', {
      session_id: sessionId,
      host,
      cwd: dir,
    });
  } catch (err) {
    // 会话照常可用; ssh_* 工具只是需要模型显式带上 host。
    log.warn('awb codex ssh target bind failed', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * 告诉 codex 这个 SSH 项目的文件到底在哪。普通 AWB 会话返回 ''。
 *
 * 工具名按 codex 的工具面写: 它没有 Claude 那套 Read / Write / Edit / Glob / Grep,
 * 命令走 `shell`、改文件走 `apply_patch`, 读文件也是用 `shell` 跑 cat/sed/rg。
 */
function sshProjectNote(cwd: string | undefined): string {
  if (!cwd?.startsWith('ssh://')) return '';
  const rest = cwd.slice('ssh://'.length);
  const slash = rest.indexOf('/');
  const host = slash < 0 ? rest : rest.slice(0, slash);
  const dir = slash < 0 ? '/' : rest.slice(slash);
  return (
    `本项目的文件在远程主机 ${host} 的 ${dir} 目录下，不在你的当前工作目录里。\n` +
    '读写这些文件必须用 beatrice_ssh 的 ssh_read / ssh_write / ssh_edit / ssh_list / ' +
    'ssh_tree / ssh_grep，命令用 ssh_exec；这些工具已经默认指向本项目的主机和目录。\n' +
    '你自己的 shell 与 apply_patch 作用在服务端的一个临时目录上，对本项目文件无效 —— ' +
    '用它们不会报错，但改不到任何东西。临时目录只适合放草稿和下载的文件。\n' +
    '用户在对话框里拖入或粘贴的附件会上传到这个临时目录的 uploads/ 下，' +
    '用 shell 按相对路径读（不是 ssh_read，它们不在远程主机上）。'
  );
}

/**
 * `deps.prepareRemoteCodexSession` 的桌面实现:AWB-backed codex 会话在
 * thread/start 之前的一次性准备。
 *
 * `workingDir` 是**桌面口径**(`awb://<ws>` 或 `ssh://host/dir`) —— MCP 代理的
 * per-project 门禁与 SSH 目标绑定都按这个口径判, 不要先翻成 Server 真实路径。
 */
export async function openAwbCodexSession(opts: {
  sessionId: string;
  workingDir: string;
  makerMemoryEnabled?: boolean;
}): Promise<{ config: Record<string, unknown>; developerInstructionsAppend: string }> {
  await bindSshSessionTarget(opts.sessionId, opts.workingDir);
  const config = buildAwbCodexMcpServersConfig({
    sessionId: opts.sessionId,
    workingDir: opts.workingDir,
    makerMemoryEnabled: opts.makerMemoryEnabled,
  });
  const developerInstructionsAppend = sshProjectNote(opts.workingDir);
  log.info('awb codex session prepared', {
    sessionId: opts.sessionId,
    workingDir: opts.workingDir,
    configKeys: Object.keys(config),
    sshProjectNote: developerInstructionsAppend.length > 0,
  });
  return { config, developerInstructionsAppend };
}
