/**
 * AWB variant of the maker-host `remoteCcQueryFactory`.
 *
 * SSH remote sessions open the cc-mgr daemon over SSH (`nc -U`). AWB sessions
 * (remoteHostId='awb') reach the SAME daemon over the AWB Server `/cc-mgr`
 * WebSocket bridge (Phase 1), so the original Claude Agent SDK interaction
 * semantics (AskUserQuestion / ExitPlanMode / permission via canUseTool →
 * approval/request reverse-RPC) apply unchanged.
 *
 * Differences from the SSH path:
 *   - transport: WebSocket bridge (not SSH exec)
 *   - cwd: AWB workspace `awb://<name>` → Server-side real path (workspace_get)
 *   - claude binary: resolved on the AWB Server, not probed over SSH
 *   - env: gateway config lives on the AWB Server (daemon spawned with
 *     `--no-strip-env`); the desktop never holds the gateway key, so we do NOT
 *     merge a desktop-built auth env — we pass the minimal env maker-core
 *     computed (model / permission selections) and let the daemon inherit the
 *     Server container's ANTHROPIC_*.
 */

import {
  type ApprovalRequestParams,
  type ApprovalRequestResult,
  type OAuthRefreshParams,
  type OAuthRefreshResult,
  type QueryStartParams,
} from '@cindy/maker-cc-manager';

import { createLogger } from '../logger.js';
import { openAwbCcManagerSession } from '../awb/ccBridge.js';
import { AwbHttpClient, AwbHttpError } from '../awb/httpClient.js';
import { createAwbNodeClient } from '../awb/controlPlane.js';
import { awbListPlugins, parseAwbWorkdir, parseAwbWorkdirParts } from '../awb/fsBridge.js';
import { readAwbSessionCredentials } from '../awb/store.js';
import {
  REMOTE_HELPER_SERVER_NAME,
  withMcpRouteIdentity,
} from '../mcp-integrations/codexHttpBridge.js';
import { getRemoteMcpBridgeToken } from '../mcp-integrations/remoteMcpBridgeToken.js';

const log = createLogger('maker-host/awb-cc');

/**
 * Fallback claude shim path on the AWB Server container. The Docker image
 * installs the native Claude Code binary via npm → `/usr/bin/claude` (symlink
 * to the ELF in the npm global prefix), NOT `/usr/local/bin/claude`.
 */
const DEFAULT_CLAUDE_BIN = '/usr/bin/claude';

/**
 * beatrice_ssh MCP: per-operator SSH tool (stdio). The bundle lives on the
 * AWB execution node at /opt/awb/cc-mgr/beatrice-ssh.cjs (ro-bound into the
 * sandbox). It runs as the operator child, so HOME is the operator's home and
 * it reads only that user's $HOME/.ssh. `node` is the cc-mgr node (on PATH in
 * the sandbox).
 */
const BEATRICE_SSH_MCP_SERVER = 'beatrice_ssh';
const BEATRICE_SSH_BUNDLE_PATH = '/opt/awb/cc-mgr/beatrice-ssh.cjs';
const BEATRICE_SSH_NODE_BIN = 'node';

function requireAwbClient(): AwbHttpClient {
  const p = readAwbSessionCredentials();
  if (!p) throw new AwbHttpError('AWB session not configured', 'not_configured');
  return createAwbNodeClient();
}

/**
 * Map `awb://<workspace>[/rel]` (desktop workingDir) → the Server-side real path
 * the cc-mgr daemon needs as the SDK `cwd`. A worktree session's workingDir is
 * `awb://<ws>/.cindy-worktrees/<name>` — the daemon must land inside that
 * worktree so agent edits stay isolated.
 */
async function resolveAwbWorkspacePath(cwd: string | undefined): Promise<string> {
  const { workspace, rel } = parseAwbWorkdirParts(cwd || 'default');
  const c = requireAwbClient();
  try {
    // workspace_get takes name|id (fs_* take workspace); retry both spellings.
    const got =
      (await c.rpc<{ path?: string }>('workspace_get', { name: workspace })) ??
      (await c.rpc<{ path?: string }>('workspace_get', { id: workspace }));
    const p = got?.path;
    if (typeof p === 'string' && p.trim()) {
      const base = p.trim().replace(/\/+$/, '');
      return rel ? `${base}/${rel}` : base;
    }
  } catch (err) {
    log.warn('awb workspace_get failed (falling back to workspace name as path)', {
      ws: workspace,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  // Best-effort fallback: daemon-side default workspace dir for this operator.
  // The daemon's SessionRegistry only uses cwd as the SDK workdir; a wrong but
  // existing dir is preferable to a hard failure when workspace_get is flaky.
  const base = `/data/operators/awb/workspaces/${workspace}`;
  return rel ? `${base}/${rel}` : base;
}

/** Resolve the `claude` shim path on the AWB Server. */
async function resolveAwbClaudeBin(): Promise<string> {
  const c = requireAwbClient();
  try {
    const caps = await c.rpc<{ engine?: string; claude_bin?: string }>('agent_capabilities', {
      agent: 'claude-code',
    });
    if (typeof caps?.claude_bin === 'string' && caps.claude_bin.trim()) {
      return caps.claude_bin.trim();
    }
  } catch (err) {
    log.debug('awb agent_capabilities claude_bin lookup failed (using default)', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return DEFAULT_CLAUDE_BIN;
}

/**
 * AWB Server model_list is the authority for AWB sessions (bare ids like
 * `deepseek-v4-flash` with operator-configured 1M windows). Desktop maker
 * capabilities often only know `deepseek/deepseek-v4-flash`, so the remoteEnv
 * map from maker-core may miss the bare id Claude Code actually runs. Merge
 * Server windows under both bare and `[1m]` keys.
 */
async function resolveAwbModelContextWindowsJson(): Promise<string | undefined> {
  const c = requireAwbClient();
  try {
    const list = await c.rpc<{
      models?: Array<{ id?: unknown; context_window?: unknown; contextWindow?: unknown }>;
    }>('model_list', {});
    const entries: Record<string, number> = {};
    for (const m of list?.models ?? []) {
      const id = typeof m?.id === 'string' ? m.id.trim() : '';
      if (!id) continue;
      const raw = m.context_window ?? m.contextWindow;
      const window = typeof raw === 'number' ? raw : Number(raw);
      if (!Number.isFinite(window) || window <= 0) continue;
      const w = Math.floor(window);
      entries[id] = w;
      if (!id.endsWith('[1m]')) entries[`${id}[1m]`] = w;
    }
    return Object.keys(entries).length > 0 ? JSON.stringify(entries) : undefined;
  } catch (err) {
    log.debug('awb model_list context windows lookup failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

/**
 * AWB Server is the plugin source of truth (operator HOME). Desktop never knows
 * the Server-side absolute paths, so ask Server for enabled plugin dirs and pass
 * them as SDK `plugins` (CLI `--plugin-dir`).
 */
async function resolveAwbSdkPlugins(): Promise<Array<{ type: 'local'; path: string }>> {
  try {
    const listed = await awbListPlugins();
    return (Array.isArray(listed.plugins) ? listed.plugins : [])
      .filter((p) => p.enabled !== false && typeof p.path === 'string' && p.path.trim())
      .map((p) => ({ type: 'local' as const, path: p.path as string }));
  } catch (err) {
    log.warn('awb plugin_list failed (session starts without extra plugins)', {
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

export async function openAwbCcQueryFactory(opts: {
  sessionId: string;
  startParams: Record<string, unknown>;
  vendorOptions?: Record<string, unknown>;
  onApprovalRequest?: (params: unknown) => Promise<unknown>;
  onOAuthRefresh?: (params: unknown) => Promise<unknown>;
}): Promise<unknown> {
  const { sessionId, startParams, onApprovalRequest, onOAuthRefresh } = opts;
  const cwd = typeof startParams.cwd === 'string' ? startParams.cwd : undefined;
  const [realCwd, claudeBin, awbWindowsJson, sdkPlugins] = await Promise.all([
    resolveAwbWorkspacePath(cwd),
    resolveAwbClaudeBin(),
    resolveAwbModelContextWindowsJson(),
    resolveAwbSdkPlugins(),
  ]);
  log.info('awb cc-mgr session open', {
    sessionId,
    realCwd,
    claudeBin,
    sdkPlugins: sdkPlugins.map((p) => p.path),
  });

  // startParams.env is built by maker-core in mode:'remote'. It carries both:
  //   - auth/endpoint fields (ANTHROPIC_*, CLAUDE_CODE_OAUTH_*) that belong to
  //     the DESKTOP (or a placeholder route) and must never reach the daemon —
  //     AWB gateway auth lives on the Server container (`--no-strip-env`).
  //   - non-auth host policy: XDT_MAKER_MODEL_CONTEXT_WINDOWS (1M catalog
  //     windows for deepseek-v4-flash etc.), CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST,
  //     CLAUDE_CODE_DISABLE_CRON, DISABLE_TELEMETRY, subagent model default.
  // Stripping the whole env previously dropped the context-window map → Claude
  // Code treated unknown models as 200K (UI ring + compaction both wrong).
  // Keep the non-auth keys; drop only the sensitive auth/endpoint set.
  const SENSITIVE_ENV_KEYS = new Set([
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
    'CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR',
    'CLAUDE_CODE_OAUTH_SCOPES',
    'CLAUDE_CODE_SUBSCRIPTION_TYPE',
    'CLAUDE_CODE_RATE_LIMIT_TIER',
    'ANTHROPIC_CUSTOM_HEADERS',
    'ANTHROPIC_BASE_URL',
    'ANTHROPIC_UNIX_SOCKET',
    'CLAUDE_CONFIG_DIR',
  ]);
  const MODEL_CONTEXT_WINDOWS_ENV = 'XDT_MAKER_MODEL_CONTEXT_WINDOWS';
  const incomingEnv =
    startParams.env && typeof startParams.env === 'object'
      ? (startParams.env as Record<string, unknown>)
      : {};
  const safeEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(incomingEnv)) {
    if (SENSITIVE_ENV_KEYS.has(key)) continue;
    if (typeof value === 'string') safeEnv[key] = value;
  }
  // Prefer AWB Server windows for bare gateway model ids (deepseek-v4-flash).
  // Merge on top of maker-core's map so desktop catalog ids remain available.
  let awbWindows: Record<string, number> = {};
  if (awbWindowsJson) {
    try {
      const base =
        typeof safeEnv[MODEL_CONTEXT_WINDOWS_ENV] === 'string'
          ? (JSON.parse(safeEnv[MODEL_CONTEXT_WINDOWS_ENV]) as Record<string, number>)
          : {};
      awbWindows = JSON.parse(awbWindowsJson) as Record<string, number>;
      safeEnv[MODEL_CONTEXT_WINDOWS_ENV] = JSON.stringify({ ...base, ...awbWindows });
    } catch {
      safeEnv[MODEL_CONTEXT_WINDOWS_ENV] = awbWindowsJson;
    }
  }

  // Parity with Server runtime_claude._sdk_model_string: 1M models must carry
  // Claude Code's `[1m]` wire suffix so compaction + modelUsage.contextWindow
  // use 1M instead of the unknown-model 200K default. maker-core may omit the
  // suffix when its desktop catalog window for the bare id is missing/low.
  let modelForDaemon = typeof startParams.model === 'string' ? startParams.model.trim() : '';
  if (modelForDaemon) {
    const bare = modelForDaemon.endsWith('[1m]')
      ? modelForDaemon.slice(0, -'[1m]'.length)
      : modelForDaemon;
    const window = awbWindows[bare] ?? awbWindows[modelForDaemon];
    if (typeof window === 'number' && window >= 1_000_000) {
      modelForDaemon = `${bare}[1m]`;
    }
  }
  log.info('awb cc-mgr start env (non-auth)', {
    sessionId,
    keys: Object.keys(safeEnv).sort(),
    hasModelContextWindows: typeof safeEnv[MODEL_CONTEXT_WINDOWS_ENV] === 'string',
    awbWindowsMerged: Boolean(awbWindowsJson),
    model: modelForDaemon || null,
  });

  let helperCleanup: () => void = () => {};
  const incomingMcp =
    startParams.mcpServers && typeof startParams.mcpServers === 'object'
      ? { ...(startParams.mcpServers as Record<string, unknown>) }
      : {};
  // beatrice_ssh MCP: per-operator SSH tool running as a stdio server on the
  // node. We always inject it (no desktop bridge / host.docker.internal): the
  // bundle reads the operator's own $HOME/.ssh, so isolation is by construction.
  // Approval for ssh_exec flows through the same cc-mgr reverse-RPC as other
  // MCP tools (canUseTool → onApprovalRequest).
  incomingMcp[BEATRICE_SSH_MCP_SERVER] = {
    type: 'stdio',
    command: BEATRICE_SSH_NODE_BIN,
    args: [BEATRICE_SSH_BUNDLE_PATH],
  };
  log.info('awb beatrice_ssh MCP injected', {
    sessionId,
    server: BEATRICE_SSH_MCP_SERVER,
    command: BEATRICE_SSH_NODE_BIN,
    args: [BEATRICE_SSH_BUNDLE_PATH],
  });
  try {
    const { ensureCodexMcpBridgeStartedForRemote } = await import('./index.js');
    const started = await ensureCodexMcpBridgeStartedForRemote();
    const helperToken = await getRemoteMcpBridgeToken();
    if (started && helperToken && started.serverNames.includes(REMOTE_HELPER_SERVER_NAME)) {
      started.bridge.registerSessionCtx(sessionId, {
        agentKind: 'claude-code',
        sessionId,
        mcpCallerKind: 'root',
        mcpCallerAttested: true,
        workingDir: cwd || '',
        remoteHostId: 'awb',
        vendorOptions: opts.vendorOptions,
      });
      helperCleanup = () => started.bridge.unregisterSessionCtx(sessionId);
      incomingMcp[REMOTE_HELPER_SERVER_NAME] = {
        type: 'http',
        url: withMcpRouteIdentity(
          `http://host.docker.internal:${started.port}/mcp/${REMOTE_HELPER_SERVER_NAME}`,
          { sessionId },
        ),
        headers: { Authorization: `Bearer ${helperToken}` },
      };
      log.info('awb helper MCP injected', {
        sessionId,
        server: REMOTE_HELPER_SERVER_NAME,
        port: started.port,
      });
    } else {
      log.warn('awb helper MCP not injected', {
        sessionId,
        hasBridge: Boolean(started),
        hasToken: Boolean(helperToken),
        servers: started?.serverNames ?? [],
      });
    }
  } catch (err) {
    log.warn('awb helper MCP injection failed', {
      sessionId,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  const startParamsForDaemon: QueryStartParams = {
    ...(startParams as unknown as QueryStartParams),
    cwd: realCwd,
    env: safeEnv,
    ...(modelForDaemon ? { model: modelForDaemon } : {}),
    ...(Object.keys(incomingMcp).length > 0 ? { mcpServers: incomingMcp } : {}),
    // SDK `plugins` (CLI --plugin-dir) — enabled plugins must be passed
    // explicitly; ~/.claude/plugins cache is not on the slash discovery chain.
    ...(sdkPlugins.length > 0
      ? {
          extraOptions: {
            ...((startParams as { extraOptions?: Record<string, unknown> }).extraOptions ?? {}),
            plugins: sdkPlugins,
          },
        }
      : {}),
  };

  const { remoteQuery, dispose } = await openAwbCcManagerSession({
    sessionId,
    startParams: startParamsForDaemon,
    claudeBinaryPath: claudeBin,
    onApprovalRequest: onApprovalRequest as
      ((params: ApprovalRequestParams) => Promise<ApprovalRequestResult>) | undefined,
    onOAuthRefresh: onOAuthRefresh as
      ((params: OAuthRefreshParams) => Promise<OAuthRefreshResult>) | undefined,
  });

  // Mirror the SSH path: transport disposer chains into remoteQuery.close.
  return Object.assign(remoteQuery, {
    close: async () => {
      helperCleanup();
      await dispose();
    },
  }) as unknown;
}
