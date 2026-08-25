/**
 * beatrice_host — 让会话里的 Claude 在**用户这台电脑**上执行命令。
 *
 * 与 beatrice_ssh 的区别是连接方向:ssh 是 Server 出站去连一台目标机(需要对方
 * 有 sshd、有可达地址);这里的执行者就是桌面 Electron 主进程自己,顺着桌面早就
 * 连着 Server 的那条 cc-mgr 回连管子被调用(见 mcp-integrations/desktopMcpProxy.ts)。
 * 所以 NAT 后的 Windows 客户端也通,且目标机什么都不用装。
 *
 * 工具面刻意与 `ssh_exec` 同形(command / cwd / timeoutMs / input,回
 * {stdout, stderr, exitCode}),模型已经会用;去掉的只有 host 与密钥 —— 目标机
 * 没得选,就是跑着这段代码的这台。
 */

import { spawn } from 'node:child_process';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { decodeOutputBuffer } from '../commands/builtins.js';
import { createLogger } from '../logger.js';

const log = createLogger('mcp/beatrice_host');

/** 与 ssh_exec 同口径,模型对这套数字已经有预期。 */
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 600_000;
const OUTPUT_CAP_CHARS = 32_000;

export type HostShell = 'default' | 'powershell';

interface SpawnPlan {
  file: string;
  args: string[];
}

/**
 * 命令行外壳的选择。
 *
 * Windows 上先 `chcp 65001`,让 git / node 这类外部工具按 UTF-8 输出。cmd 内置命令
 * (`dir` 等)无视 chcp,仍走 OEM/GBK,由 `decodeOutputBuffer` 在收齐字节后兜底。
 * PowerShell 显式把 OutputEncoding 拨到 UTF-8。
 */
export function planShell(command: string, shell: HostShell): SpawnPlan {
  if (process.platform === 'win32') {
    if (shell === 'powershell') {
      return {
        file: 'powershell.exe',
        args: [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${command}`,
        ],
      };
    }
    return {
      file: process.env.COMSPEC || 'cmd.exe',
      args: ['/d', '/s', '/c', `chcp 65001>nul & ${command}`],
    };
  }
  if (shell === 'powershell') {
    return { file: 'pwsh', args: ['-NoProfile', '-NonInteractive', '-Command', command] };
  }
  return { file: '/bin/sh', args: ['-c', command] };
}

/**
 * 杀掉整棵进程树,而不是只杀外层 shell。
 *
 * 命令都包在 `sh -c` / `cmd /c` 里,直接 SIGTERM 那个 shell 的话,真正在跑的
 * 子进程(`sleep`、`pnpm build`…)会活下来继续占着 stdout 管道,close 事件永远
 * 不来 —— 超时形同虚设。posix 靠 detached 给子进程独立进程组后按负 pid 杀组,
 * Windows 用 taskkill /T。
 */
function killTree(pid: number): void {
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* 已经没了 */
    }
  }
}

function cap(text: string): { text: string; truncated: boolean } {
  if (text.length <= OUTPUT_CAP_CHARS) return { text, truncated: false };
  return { text: text.slice(0, OUTPUT_CAP_CHARS), truncated: true };
}

function payload(value: Record<string, unknown>, isError = false) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }],
    ...(isError ? { isError: true as const } : {}),
  };
}

export interface HostExecRequest {
  command: string;
  cwd?: string;
  timeoutMs?: number;
  input?: string;
  shell?: HostShell;
  detached?: boolean;
}

export interface HostExecResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  truncated?: true;
  timedOut?: true;
  pid?: number;
  detached?: true;
}

export async function runHostCommand(req: HostExecRequest): Promise<HostExecResult> {
  const { file, args } = planShell(req.command, req.shell ?? 'default');
  const cwd = req.cwd?.trim() || undefined;

  // detached:脱离本进程的进程树活下去。存在的唯一理由是「重启客户端」——
  // 杀 electron 进程树会连带杀掉执行命令的这个子进程自己,不脱离就没法自举。
  if (req.detached) {
    const child = spawn(file, args, { cwd, detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    log.info('detached spawn', { pid: child.pid, cwd });
    return { stdout: '', stderr: '', exitCode: null, pid: child.pid, detached: true };
  }

  const timeout = Math.min(
    Math.max(Number(req.timeoutMs) || DEFAULT_TIMEOUT_MS, 1),
    MAX_TIMEOUT_MS,
  );

  return await new Promise<HostExecResult>((resolve) => {
    // detached 只是为了拿到独立进程组好整组杀(见 killTree),不 unref —— 我们仍然
    // 要等它、要收它的输出。
    const child = spawn(file, args, {
      cwd,
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    // 收原始字节,不在 chunk 边界 toString —— 多字节字符可能被切在两个 chunk 之间。
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) killTree(child.pid);
    }, timeout);

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });
    if (req.input !== undefined) {
      child.stdin?.end(req.input);
    } else {
      child.stdin?.end();
    }

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ stdout: '', stderr: String(err?.message ?? err), exitCode: null });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const out = cap(decodeOutputBuffer(Buffer.concat(stdoutChunks)));
      const err = cap(decodeOutputBuffer(Buffer.concat(stderrChunks)));
      resolve({
        stdout: out.text,
        stderr: err.text,
        exitCode: code,
        ...(out.truncated || err.truncated ? { truncated: true as const } : {}),
        ...(timedOut ? { timedOut: true as const } : {}),
      });
    });
  });
}

const DESCRIPTION =
  '在**用户本人的这台电脑**上执行一条命令并返回 {stdout, stderr, exitCode}。' +
  '注意:这台机器与你自己所在的机器不是同一台 —— 你的 Bash 工具跑在会话所在的' +
  '服务器上,本工具跑在用户面前那台桌面(通常是 Windows)。两边的文件路径互不相通,' +
  '不要把工作区路径当作 cwd 传进来;需要知道本机路径就先用本工具查(如 `cd`、`pwd`)。' +
  'exitCode 非 0 会如实返回(不算工具错误),由你判断语义。' +
  `默认超时 ${DEFAULT_TIMEOUT_MS / 1000}s(可调,上限 ${MAX_TIMEOUT_MS / 1000}s);` +
  '更长的任务请后台跑再用本工具轮询。';

export function createHostExecMcpServer(): McpServer {
  const server = new McpServer(
    { name: 'beatrice_host', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );

  server.tool(
    'host_exec',
    DESCRIPTION,
    {
      command: z.string().min(1).describe('要在用户本机 shell 里执行的命令(原样传入)'),
      cwd: z.string().optional().describe('用户本机的工作目录(绝对路径)。省略则用桌面进程当前目录。'),
      timeoutMs: z
        .number()
        .int()
        .positive()
        .max(MAX_TIMEOUT_MS)
        .optional()
        .describe(`超时毫秒数,默认 ${DEFAULT_TIMEOUT_MS}`),
      input: z.string().optional().describe('写入命令 stdin 的内容(可选)'),
      shell: z
        .enum(['default', 'powershell'])
        .optional()
        .describe('外壳:default = Windows 上 cmd.exe / 其它平台 sh;powershell = PowerShell'),
      detached: z
        .boolean()
        .optional()
        .describe(
          '脱离桌面进程树后台执行,立刻返回 {pid} 而不等结果、不回收输出。' +
            '只在命令会杀掉桌面进程自身时才需要(例如重启 Beatrice 客户端);' +
            '普通命令一律不要开,否则你拿不到任何输出。',
        ),
    },
    async (args) => {
      try {
        const result = await runHostCommand(args as HostExecRequest);
        return payload({ ...result });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.warn('host_exec failed', { message });
        return payload({ error: 'EXEC_FAILED', message }, true);
      }
    },
  );

  return server;
}
