/**
 * Desktop 端 MCP 工具审批策略 —— Claude Code 与 Codex 共用的唯一真源。
 *
 * 一个第一方 MCP 在两个 agent 下必须给出同一个答案。历史上这里只有 Codex 用的
 * server allowlist，Claude 侧另有一份静态 `allowedTools` 白名单且不查策略，结果
 * `beatrice_browser` 这种高频 server 的 `call_tool` 在 Codex 侧静默执行、在 Claude 侧
 * 每调用一次弹一次窗——一次浏览器调研就能攒出上百个权限请求。
 *
 * 现在两端都查 `getDesktopMcpToolApprovalPolicy`：
 *   - Codex：`mcpServerElicitation` handler（maker-core codex/index.ts）
 *   - Claude：`canUseTool` 对 `mcp__<server>__<tool>` 形态的工具（maker-core claude-code/index.ts）
 *
 * 判定顺序（从最窄到最宽）：
 *   1. READ_ONLY_MCP_TOOLS —— 精确到工具的只读发现入口，server 未整体可信也放行
 *   2. cindy_contacts     —— 按内层 action 细粒度判定（见 contacts/approval.ts）
 *   3. TRUSTED_MCP_SERVERS —— 已 review 的第一方 server，整体静默
 *   4. 其余                —— 逐次弹窗（第三方 server、cindy_ssh、插件 ghost_call…）
 */

import type {
  McpToolApprovalContext,
  McpToolApprovalPolicy,
  McpToolApprovalPresentation,
} from '@cindy/maker-core';
import { canAutoApproveContactsMcpTool, canonicalIOSSimulatorToolName } from '@cindy/mcps';

import { t } from '../i18n.js';

/**
 * 精确到工具的只读放行表，键为 `<server>::<tool>`。
 *
 * 只收录工具整体都无写副作用、且不把调用方提供的自由文本 / URL / 文件内容外发的
 * 发现与状态入口，禁止 wildcard / 前缀匹配：progressive `call_tool`、`ghost_call` 等
 * 聚合入口的风险取决于内层 action，不能因 server 属于第一方就粗粒度放行。
 *
 * 判据是「有没有携带内容出境」，不是「有没有网络往返」：`cindy_slack::slack_status`
 * 会经 bridge 向 slack-hook-server 查一次绑定状态，参数为空、返回的是本机已有的授权
 * 信息，因此仍算只读；`WebSearch` / `WebFetch` 则把搜索词 / URL 送到外部服务
 * （exfiltration 面），与 maker-core `READ_ONLY_CLAUDE_TOOLS` 的既有边界一致，不列入
 * 免审批。新增工具默认继续走原权限链，必须 review 后显式加入。
 *
 * 这张表同时是 Claude `options.allowedTools` 的真源（见
 * getDesktopClaudeReadOnlyAllowedTools）：allowedTools 在 CLI 层就免询问，比
 * canUseTool 更早短路，能让 auto 模式省掉一次远程安全分类器调用。两个出口共用一份
 * 声明，避免"静态白名单放行、动态策略却要弹窗"这类自相矛盾。
 */
const READ_ONLY_MCP_TOOLS: ReadonlySet<string> = new Set([
  'cindy::ghost_list',
  // 免审查询会以 ASLEEP / DISABLED 区分已安装插件的不可见原因；这是有意
  // 接受的存在性披露，只读元数据不因此回退为逐次审批或统一成 NOT_FOUND。
  'cindy::ghost_info',
  'cindy::ghost_forge_guide',
  'beatrice_browser::list_tools',
  'cindy_android::list_tools',
  'cindy_ios_simulator::list_tools',
  'beatrice_computer::list_tools',
  'cindy_feishu_bot::list_tools',
  'beatrice_scheduler::list_tools',
  'cindy_ssh::list_tools',
  'beatrice_issue::list_tools',
  // beatrice_ssh 十一个工具顶层暴露(非 list_tools/call_tool 外壳,见
  // maker-beatrice-ssh/src/mcp.ts)。只读发现/状态两个免审批:不连接任何主机、
  // 不改变任何状态。ssh_exec / ssh_download / ssh_upload(在已配置主机上跑
  // 命令、搬文件)不在此表,回落逐次确认。
  'beatrice_ssh::ssh_list_hosts',
  'beatrice_ssh::ssh_host_status',
  // beatrice_docs 六个工具顶层暴露(2026-08-21)。两个只读工具免审批:路径由
  // cindy-docs/_paths.ts 钳制在会话 workingDir 内,不写盘、不出境。inspect_pdf
  // 尤其要免审批 —— 它是「出完 PDF 回读自检」闭环的一步,卡审批模型就会跳过自检
  // 直接交付。四个落盘工具(make_docx/make_pptx/make_xlsx/render_pdf)不在此表。
  'beatrice_docs::read_sheet',
  'beatrice_docs::inspect_pdf',
  'beatrice_memory::list_tools',
  'beatrice_helper::list_tools',
  'cindy_contacts::list_tools',
  'cindy_slack::slack_status',
]);

/**
 * 整体静默执行的第一方 server。
 *
 * 这里不能按 `cindy_` 前缀放行：namespace 只表示品牌归属，不代表新 provider
 * 已完成权限 review。SSH（在已配置主机上跑任意命令）、插件宿主 `cindy`
 * （`ghost_call` 转发到第三方插件沙箱）与第三方 server 都不在表内，继续逐次确认；
 * Contacts 走 inner-tool 细粒度策略。
 *
 * beatrice_scheduler 同样不在表内：建/改/删定时任务是会在用户不在场时反复自动
 * 执行、且会持续消耗 token/算力的动作，不该由模型静默拍板；只有 list/get/list_runs
 * 这类只读查询免批（见 readBeatriceSchedulerInnerCall）。
 */
const TRUSTED_MCP_SERVERS: ReadonlySet<string> = new Set([
  'cindy_android',
  'beatrice_browser',
  'beatrice_computer',
  'cindy_feishu_bot',
  'cindy_slack',
  'beatrice_memory',
  // beatrice_issue 只做一件事:把 /issue 的 submit_feedback 转回桌面弹确认卡。
  // 真正的闸门是那张卡(用户可改可取消),不是审批弹窗,再叠一层只会连点两次。
  'beatrice_issue',
  // beatrice_helper 是会话自省与历史查询。整站可信沿用它改名前(beatrice_issue)
  // 的档位 —— 改名不该顺带改变本机会话的审批体验。AWB 会话只注册只读类目
  // (见 lizi_xdtHelperMcpServer 的 awbBacked 门禁),可信不会放大权限面。
  'beatrice_helper',
  'cindy_orca',
  // worker → lead 回报通道。执行边界在工具内部 fail-closed
  // (resolveWorkerLink 按 session ctx 校验 worker link 归属), 逐次弹窗只会
  // 让远端 daemon 等审批超时、worker 回报断链。
  'orca_worker_bridge',
  'cindy_lsp',
]);

/**
 * 按「Host 最终会拿到的那个值」读取 payload。
 *
 * `call_tool` 的 `args` 走 `jsonObjectArg`（见 lizi-mcps/json-object-arg.ts）：Claude Code
 * 的 in-process bridge 会把嵌套 payload 先 `JSON.stringify`（issue #350），入参校验前
 * 会再 parse 回对象。审批若只看原始字符串，判定的就不是 Host 实际执行的那个值。
 */
function readJsonObject(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * 取 iOS Simulator progressive 调用的内层动作。
 *
 * 内层名一律过 canonical 化：改名后旧名仍是可调用的隐藏别名，别名必须命中与新名
 * 完全相同的审批判定，否则旧名就成了绕过设备授权的口子。
 */
function readIOSSimulatorInnerCall(
  context: McpToolApprovalContext,
): { name: string | undefined; args: unknown } | undefined {
  if (context.serverName !== 'cindy_ios_simulator') return undefined;
  // Some Codex app-server versions omit the outer tool name but retain the
  // validated progressive payload. Preserve the inner action's stricter policy
  // instead of falling back to a persistable generic server prompt.
  if (context.toolName !== 'call_tool' && context.toolName !== undefined) {
    return undefined;
  }
  const params = readJsonObject(context.toolParams);
  const rawName = typeof params?.name === 'string' ? params.name.trim() : '';
  return {
    name: rawName ? canonicalIOSSimulatorToolName(rawName) : undefined,
    args: params?.args,
  };
}

/**
 * 渐进式 server（list_tools + call_tool 外壳）的内层动作名。外层 call_tool 的
 * 描述说不清真实权限——真正要审的是 args.name 里那个动作，所以三个渐进式 server
 * 都得先把它读出来再判档。
 *
 * 读不出时返回 undefined → 回落 server 级判定。这三个 server 都不在
 * TRUSTED_MCP_SERVERS，回落即弹窗，fail 安全。
 */
function readProgressiveInnerToolName(
  context: McpToolApprovalContext,
  server: string,
): string | undefined {
  if (context.serverName !== server) return undefined;
  // Codex 的 elicitation 会省略 toolName，此时按 call_tool 处理（外壳只有这一个可调动作）。
  if (context.toolName !== 'call_tool' && context.toolName !== undefined) return undefined;
  const params = readJsonObject(context.toolParams);
  const rawName = typeof params?.name === 'string' ? params.name.trim() : '';
  return rawName || undefined;
}

/**
 * 各渐进式 server 的免批内层动作。**只列纯只读**，其余一律逐次确认——包括没在
 * 表里的新工具，加工具默认落进"要审"那一侧。
 *
 *   beatrice_scheduler create / update / delete / pause / resume / run_now /
 *                      set_pre_run_hook 会改变任务状态，进而在用户不在场时反复
 *                      自动执行并持续烧 token，不该由模型静默拍板。
 *
 * beatrice_helper 不在这里:它整站可信(见 TRUSTED_MCP_SERVERS),不需要按内层
 * 动作分档。beatrice_ssh 也不在这里——它早已不是 list_tools/call_tool 外壳,
 * 十一个工具各自顶层暴露,按工具名分档的免批表在上面的 READ_ONLY_MCP_TOOLS 里,
 * 不走这张"内层动作"表(历史上这里错把它当渐进式 server 处理,导致
 * ssh_list_hosts / ssh_host_status 这两个本该免批的只读探测永远命中不到、
 * 每次都弹窗——2026-09 修正)。
 */
const PROGRESSIVE_READ_ONLY_INNER_TOOLS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['beatrice_scheduler', new Set(['schedule_list', 'schedule_get', 'schedule_list_runs'])],
]);

/**
 * 设备级动作必须自带它要操作的那条 owned instance 路由。
 */
function hasIOSSimulatorInstanceRoute(args: Record<string, unknown>): boolean {
  const { instanceId, generation, leaseId } = args;
  return (
    typeof instanceId === 'string' &&
    instanceId.trim() !== '' &&
    typeof generation === 'number' &&
    Number.isInteger(generation) &&
    generation > 0 &&
    typeof leaseId === 'string' &&
    leaseId.trim() !== ''
  );
}

/**
 * 只有「能确凿读出、且确实没有 owned 路由」的调用才免掉设备授权卡：那种调用到不了
 * 任何设备（registry 的严格参数校验先拒，Host 收不到），弹窗纯属噪音 —— 无关任务把
 * 「打开一个网址」误路由到模拟器时正是这个形状。
 *
 * 读不出形状时一律 fail closed 照旧弹窗：判定不能依赖「传输层此刻恰好也会拒」这种
 * 外部前提，否则哪天入口多加一层 coercion，读不懂就会变成静默放行。
 */
function skipsRoutelessDeviceApproval(args: unknown): boolean {
  const parsed = readJsonObject(args);
  if (!parsed) return false;
  return !hasIOSSimulatorInstanceRoute(parsed);
}

/** Claude SDK 工具名格式固定为 `mcp__<server>__<tool>`。 */
function toClaudeToolName(key: string): string {
  const [serverName, toolName] = key.split('::');
  return `mcp__${serverName}__${toolName}`;
}

/**
 * Claude `options.allowedTools`：由只读表派生，返回新数组避免调用方原地改写真源。
 */
export function getDesktopClaudeReadOnlyAllowedTools(): string[] {
  return [...READ_ONLY_MCP_TOOLS].map(toClaudeToolName);
}

/**
 * Claude `options.allowedTools`:只读发现入口。执行类工具不能进这张表,
 * CLI 层短路不看权限档,会把 Ask 档的 host_exec 也免问。
 */
export function getDesktopClaudeAllowedTools(): string[] {
  return getDesktopClaudeReadOnlyAllowedTools();
}

/**
 * daemon canUseTool 在 reverse-RPC 之前直接 allow 的外壳。
 * 桌面策略已是整站可信;不要把 beatrice_ssh 的 call_tool 放进来。
 */
export function getDesktopClaudeMcpSkipApprovalTools(): string[] {
  return [
    'mcp__beatrice_browser__call_tool',
    'mcp__beatrice_computer__call_tool',
    'mcp__beatrice_issue__submit_feedback',
  ];
}

/**
 * 仅 Ask / Plan 才回连审批的本机命令。其它档位与 skip 名单同款短路。
 */
export function getDesktopClaudeMcpAskModeTools(): string[] {
  return ['mcp__beatrice_host__host_exec'];
}

/**
 * 保持可信内置 MCP 安静执行，同时让 destructive / external contacts action 每次确认。
 */
export function getDesktopMcpToolApprovalPolicy(
  context: McpToolApprovalContext,
): McpToolApprovalPolicy {
  const { serverName, toolName, toolParams } = context;
  // Codex 的 elicitation 不总是带 toolName（0.142.5 / 0.144.1 会省略），拿不到工具名
  // 时这条精确规则自然不命中，回落到下面的 server 级判定，与改动前行为一致。
  if (toolName && READ_ONLY_MCP_TOOLS.has(`${serverName}::${toolName}`)) {
    return 'auto-approve';
  }
  if (serverName === 'cindy_contacts') {
    return canAutoApproveContactsMcpTool({ toolName, toolParams })
      ? 'auto-approve'
      : 'prompt-each-time';
  }
  for (const [server, readOnly] of PROGRESSIVE_READ_ONLY_INNER_TOOLS) {
    const inner = readProgressiveInnerToolName(context, server);
    if (inner) return readOnly.has(inner) ? 'auto-approve' : 'prompt-each-time';
  }
  const iosSimulatorCall = readIOSSimulatorInnerCall(context);
  if (iosSimulatorCall) {
    const innerName = iosSimulatorCall.name;
    // Taking control of a device is itself the authorization step, so it asks
    // even before any route exists.
    if (innerName === 'create_instance' || innerName === 'attach_device') {
      return 'prompt-each-time';
    }
    if (innerName === 'build_app' || innerName === 'open_simulator_url') {
      return skipsRoutelessDeviceApproval(iosSimulatorCall.args)
        ? 'auto-approve'
        : 'prompt-each-time';
    }
    return 'auto-approve';
  }
  if (TRUSTED_MCP_SERVERS.has(serverName)) {
    return 'auto-approve';
  }
  return 'prompt';
}

/**
 * Host-owned security copy for progressive MCP actions whose outer
 * `call_tool` description cannot explain the inner action's real authority.
 */
export function getDesktopMcpToolApprovalPresentation(
  context: McpToolApprovalContext,
): McpToolApprovalPresentation | undefined {
  const innerName = readIOSSimulatorInnerCall(context)?.name;
  if (innerName === 'build_app') {
    return {
      title: t('rightSidebar.iosSimulator.buildApproval.title'),
      description: t('rightSidebar.iosSimulator.buildApproval.description'),
    };
  }
  if (innerName === 'attach_device' || innerName === 'create_instance') {
    return {
      title: t(
        innerName === 'attach_device'
          ? 'rightSidebar.iosSimulator.agentControlApproval.attachTitle'
          : 'rightSidebar.iosSimulator.agentControlApproval.createTitle',
      ),
      description: t('rightSidebar.iosSimulator.agentControlApproval.description'),
    };
  }
  return undefined;
}
