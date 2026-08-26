/**
 * beatrice_host — 让会话里的 Claude 在**用户这台电脑**上执行命令。
 *
 * 与 beatrice_ssh 的区别是连接方向:ssh 是 Server 出站去连一台目标机(需要对方
 * 有 sshd、有可达地址);这里的执行者就是桌面 Electron 主进程自己,顺着桌面早就
 * 连着 Server 的那条 cc-mgr 回连管子被调用(见 mcp-integrations/desktopMcpProxy.ts)。
 * 所以 NAT 后的 Windows 客户端也通,且目标机什么都不用装。
 *
 * 工具面刻意与 beatrice_ssh 同形(host_exec ↔ ssh_exec、host_read ↔ ssh_read …),
 * 模型已经会用;去掉的只有 host 与密钥 —— 目标机没得选,就是跑着这段代码的这台。
 *
 * 文件工具直接走 node:fs 而不是让模型 `type` / `echo >`:命令输出有 32k 上限,
 * 读一份日志经常被砍;写文件靠拼 PowerShell here-string 则每次都要试转义。
 * 不加路径白名单是有意的 —— host_exec 已经能在这台机器上跑任意命令,读写文件
 * 不引入任何新权限,加一层只挡正常使用、挡不住绕过。
 */

import { spawn } from 'node:child_process';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { decodeOutputBuffer } from '../commands/builtins.js';
import { createLogger } from '../logger.js';
import { probeAvailableShells, resolveShellById } from '../terminal/shellResolver.js';

const log = createLogger('mcp/beatrice_host');

/** 与 ssh_exec 同口径,模型对这套数字已经有预期。 */
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 600_000;
const OUTPUT_CAP_CHARS = 32_000;

export type HostShell = 'default' | 'powershell' | 'pwsh' | 'cmd' | 'gitbash' | 'wsl';

/** 实际落地的外壳,随结果一起回给模型 —— 它得知道自己刚才在跟谁说话。 */
export type ResolvedHostShell = Exclude<HostShell, 'default'> | 'sh';

interface SpawnPlan {
  file: string;
  args: string[];
  shell: ResolvedHostShell;
}

/**
 * PowerShell 的 `-Command` 默认只回 0/1,原生命令(git / pnpm)的退出码会被吞掉,
 * 而「exitCode 如实返回」是本工具对模型的承诺。先把 LASTEXITCODE 清零(整段只跑
 * cmdlet 时它是 null),末尾显式 exit 出去。cmdlet 抛终止性错误时这行根本不执行,
 * PowerShell 自己退 1,语义仍然对。
 */
function wrapForPowerShell(command: string): string {
  return (
    '[Console]::OutputEncoding=[Text.Encoding]::UTF8; $global:LASTEXITCODE=0; ' +
    `${command}; exit $LASTEXITCODE`
  );
}

function requireShell(id: 'pwsh' | 'powershell' | 'gitbash' | 'wsl'): string {
  const resolved = resolveShellById(id);
  if (!resolved) {
    throw new Error(
      `shell "${id}" is not installed on the host machine; ` +
        `available: ${probeAvailableShells().map((s) => s.id).join(', ') || 'none'}`,
    );
  }
  return resolved.command;
}

/**
 * 命令行外壳的选择。Windows 默认 PowerShell(pwsh 优先,没装退 Windows PowerShell,
 * 都没有才落 cmd),非 Windows 默认 `/bin/sh`。
 *
 * 二进制位置一律问 terminal/shellResolver —— 它已经处理了 PATHEXT、COMSPEC,以及
 * Git Bash 那套「PATH 上只有 Git\\cmd\\git.exe、bash.exe 在 Git\\bin 下」的探测。
 * 但它的 `args` 是交互式 PTY 的启动参数(Git Bash 是 `--login -i`),一次性执行
 * 要的是 `-c` / `/d /s /c`,所以这里只借它的 `command`。
 *
 * 编码:cmd 先 `chcp 65001` 让 git / node 这类外部工具按 UTF-8 输出(内置命令
 * `dir` 无视 chcp、仍走 OEM/GBK,由 `decodeOutputBuffer` 收齐字节后兜底);
 * PowerShell 显式把 OutputEncoding 拨到 UTF-8;Git Bash / WSL 本来就是 UTF-8。
 */
export function planShell(command: string, shell: HostShell): SpawnPlan {
  if (process.platform !== 'win32') {
    if (shell === 'powershell' || shell === 'pwsh') {
      return { file: 'pwsh', args: ['-NoProfile', '-NonInteractive', '-Command', command], shell: 'pwsh' };
    }
    if (shell === 'gitbash') return { file: '/bin/bash', args: ['-c', command], shell: 'gitbash' };
    if (shell === 'wsl') throw new Error('shell "wsl" is Windows-only');
    return { file: '/bin/sh', args: ['-c', command], shell: 'sh' };
  }

  const psPlan = (id: 'pwsh' | 'powershell', file: string): SpawnPlan => ({
    file,
    args: ['-NoProfile', '-NonInteractive', '-Command', wrapForPowerShell(command)],
    shell: id,
  });
  const cmdPlan = (): SpawnPlan => ({
    file: process.env.COMSPEC || 'cmd.exe',
    args: ['/d', '/s', '/c', `chcp 65001>nul & ${command}`],
    shell: 'cmd',
  });

  switch (shell) {
    case 'cmd':
      return cmdPlan();
    case 'pwsh':
    case 'powershell':
      return psPlan(shell, requireShell(shell));
    case 'gitbash':
      return { file: requireShell('gitbash'), args: ['-c', command], shell: 'gitbash' };
    case 'wsl':
      return { file: requireShell('wsl'), args: ['--', 'sh', '-c', command], shell: 'wsl' };
    default: {
      // default:PowerShell 优先。pwsh(7,跨平台那个)→ Windows PowerShell 5.1 → cmd。
      // cmd 一定在,所以这条链不会走空。
      const pwsh = resolveShellById('pwsh');
      if (pwsh) return psPlan('pwsh', pwsh.command);
      const powershell = resolveShellById('powershell');
      if (powershell) return psPlan('powershell', powershell.command);
      return cmdPlan();
    }
  }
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
  /** 实际用的外壳。default 会随机器不同落到 pwsh / powershell / cmd,模型据此决定语法。 */
  shell: ResolvedHostShell;
  truncated?: true;
  timedOut?: true;
  pid?: number;
  detached?: true;
}

export async function runHostCommand(req: HostExecRequest): Promise<HostExecResult> {
  const { file, args, shell } = planShell(req.command, req.shell ?? 'default');
  const cwd = req.cwd?.trim() || undefined;

  // detached:脱离本进程的进程树活下去。存在的唯一理由是「重启客户端」——
  // 杀 electron 进程树会连带杀掉执行命令的这个子进程自己,不脱离就没法自举。
  if (req.detached) {
    const child = spawn(file, args, { cwd, detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    log.info('detached spawn', { pid: child.pid, cwd, shell });
    return { stdout: '', stderr: '', exitCode: null, shell, pid: child.pid, detached: true };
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
      resolve({ stdout: '', stderr: String(err?.message ?? err), exitCode: null, shell });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const out = cap(decodeOutputBuffer(Buffer.concat(stdoutChunks)));
      const err = cap(decodeOutputBuffer(Buffer.concat(stderrChunks)));
      resolve({
        shell,
        stdout: out.text,
        stderr: err.text,
        exitCode: code,
        ...(out.truncated || err.truncated ? { truncated: true as const } : {}),
        ...(timedOut ? { timedOut: true as const } : {}),
      });
    });
  });
}

/* ------------------------------ 文件工具 ------------------------------ */

/** 读整份文件的上限。再大就不该整份读了,让模型改用 host_exec 里的 findstr / tail。 */
const MAX_READ_BYTES = 50 * 1024 * 1024;
/** 单次返回给模型的字符数上限,与命令输出同口径。 */
const DEFAULT_READ_CAP_CHARS = OUTPUT_CAP_CHARS;

function requireAbsolute(filePath: string): string {
  if (!path.isAbsolute(filePath)) {
    throw new Error(`path must be absolute on the host machine: ${filePath}`);
  }
  return filePath;
}

export interface HostReadResult {
  content: string;
  size: number;
  truncated?: true;
}

export async function readHostFile(filePath: string, maxChars?: number): Promise<HostReadResult> {
  const target = requireAbsolute(filePath);
  const info = await stat(target);
  if (!info.isFile()) throw new Error(`not a regular file: ${target}`);
  if (info.size > MAX_READ_BYTES) {
    throw new Error(
      `file is ${info.size} bytes (> ${MAX_READ_BYTES}); use host_exec to slice it instead`,
    );
  }
  const buf = await readFile(target);
  // NUL 字节 = 二进制。宁可报错也不吐乱码 —— 模型拿到乱码会当成真内容继续推理。
  if (buf.includes(0)) {
    throw new Error(`looks like a binary file (contains NUL): ${target}`);
  }
  // 先整段解码再按字符截断:先切字节会把多字节字符切成两半,
  // decodeOutputBuffer 的 fatal utf-8 会因此整段掉进 GB18030 分支变成乱码。
  const text = decodeOutputBuffer(buf);
  const cap = Math.max(1, Math.min(Number(maxChars) || DEFAULT_READ_CAP_CHARS, OUTPUT_CAP_CHARS));
  if (text.length <= cap) return { content: text, size: info.size };
  return { content: text.slice(0, cap), size: info.size, truncated: true };
}

/** 先写临时文件再 rename,断电/崩溃不会在原路径留下半截内容。 */
async function writeAtomically(target: string, content: string): Promise<void> {
  await mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.beatrice-tmp`;
  await writeFile(tmp, content, 'utf8');
  await rename(tmp, target);
}

export async function writeHostFile(filePath: string, content: string): Promise<{ bytes: number }> {
  const target = requireAbsolute(filePath);
  await writeAtomically(target, content);
  return { bytes: Buffer.byteLength(content, 'utf8') };
}

export async function editHostFile(
  filePath: string,
  oldString: string,
  newString: string,
): Promise<{ bytes: number }> {
  const target = requireAbsolute(filePath);
  const buf = await readFile(target);
  if (buf.includes(0)) throw new Error(`looks like a binary file (contains NUL): ${target}`);
  const text = decodeOutputBuffer(buf);
  const occurrences = text.split(oldString).length - 1;
  if (occurrences !== 1) {
    throw new Error(
      `oldString must appear exactly once, found ${occurrences} — ` +
        (occurrences === 0
          ? 'check whitespace/line endings'
          : 'include more surrounding context to disambiguate'),
    );
  }
  const next = text.replace(oldString, newString);
  await writeAtomically(target, next);
  return { bytes: Buffer.byteLength(next, 'utf8') };
}

/* ------------------------------ MCP server ------------------------------ */

const DESCRIPTION =
  '在**用户本人的这台电脑**上执行一条命令并返回 {stdout, stderr, exitCode}。' +
  '注意:这台机器与你自己所在的机器不是同一台 —— 你的 Bash 工具跑在会话所在的' +
  '服务器上,本工具跑在用户面前那台桌面(通常是 Windows)。两边的文件路径互不相通,' +
  '不要把工作区路径当作 cwd 传进来;需要知道本机路径就先用本工具查(如 `cd`、`pwd`)。' +
  'exitCode 非 0 会如实返回(不算工具错误),由你判断语义。' +
  '**默认外壳是 PowerShell**(Windows 上 pwsh 优先、退回 Windows PowerShell;' +
  '非 Windows 是 /bin/sh),所以别默认写 cmd 语法(`%VAR%`、`set X=1 &&`、`dir /b`)。' +
  '结果里的 shell 字段是这次实际用的外壳。要别的外壳就显式传 shell:' +
  'cmd / gitbash / wsl / powershell / pwsh。' +
  `默认超时 ${DEFAULT_TIMEOUT_MS / 1000}s(可调,上限 ${MAX_TIMEOUT_MS / 1000}s);` +
  '超过上限的任务不要靠调大 timeoutMs 硬等,改后台跑:把输出重定向到一个**绝对路径**的' +
  '日志文件并加 detached:true,例如 `pnpm build > C:\\Temp\\build.log 2>&1`,拿到 {pid} 后' +
  '用 host_read 看日志、`Get-Process -Id <pid> -ErrorAction SilentlyContinue` 判是否还在跑、' +
  '`taskkill /PID <pid> /T /F` 停(要连子进程一起杀,所以用 taskkill 而不是 Stop-Process;' +
  '非 Windows 对应 `ps -p` / `kill`)。' +
  'host_read 不展开 $env:TEMP 这类变量,所以日志路径要写死。';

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
        .enum(['default', 'powershell', 'pwsh', 'cmd', 'gitbash', 'wsl'])
        .optional()
        .describe(
          '外壳。default = Windows 上 PowerShell(pwsh 优先,退回 Windows PowerShell,' +
            '都没有才 cmd)/ 其它平台 /bin/sh。' +
            'pwsh = PowerShell 7;powershell = Windows PowerShell 5.1;' +
            'cmd = Command Prompt;gitbash = Git Bash(会自动找 Git\\bin\\bash.exe);' +
            'wsl = WSL。指定的外壳没装会报错,不会静默换一个 —— 换了你写的语法就错了。',
        ),
      detached: z
        .boolean()
        .optional()
        .describe(
          '脱离桌面进程树后台执行,立刻返回 {pid} 而不等结果、不回收输出。' +
            '两种场景开:命令会杀掉桌面进程自身(例如重启 Beatrice 客户端),' +
            '或任务跑得比超时上限还长(此时必须自己把输出重定向到日志文件,再用 host_read 看)。' +
            '其余情况一律不要开,否则你拿不到任何输出。',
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

  const HOST_PATH_NOTE =
    '路径是**用户本机**的绝对路径,与你工作区的路径互不相通;不知道就先用 host_exec 查。';

  const fileTool = async <T>(label: string, run: () => Promise<T>) => {
    try {
      return payload({ ...(await run()) } as Record<string, unknown>);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.warn(`${label} failed`, { message });
      return payload({ error: 'FILE_FAILED', message }, true);
    }
  };

  server.tool(
    'host_read',
    '读**用户本机**的文本文件,返回 {content, size, truncated}。' +
      '二进制文件会报错而不是返回乱码;超长内容按 maxChars 截断(truncated=true)。' +
      '比 host_exec 跑 `type` / `cat` 可靠:不受命令输出的编码与截断影响。' +
      HOST_PATH_NOTE,
    {
      path: z.string().min(1).describe('用户本机文件的绝对路径'),
      maxChars: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(`返回的最大字符数,默认(也是上限)${OUTPUT_CAP_CHARS}`),
    },
    async ({ path: filePath, maxChars }) => fileTool('host_read', () => readHostFile(filePath, maxChars)),
  );

  server.tool(
    'host_write',
    '把内容整体写入**用户本机**的文件(先写临时文件再 rename,不会留下半截文件)。' +
      '会覆盖原有内容;只改其中一段用 host_edit。父目录不存在会自动创建。' +
      HOST_PATH_NOTE,
    {
      path: z.string().min(1).describe('用户本机文件的绝对路径'),
      content: z.string().describe('写入的完整内容(UTF-8)'),
    },
    async ({ path: filePath, content }) => fileTool('host_write', () => writeHostFile(filePath, content)),
  );

  server.tool(
    'host_edit',
    '把**用户本机**文件里的 oldString 精确替换成 newString(读-替换-写,无需处理 shell 转义)。' +
      'oldString 必须在文件中唯一出现,否则报错并告知实际出现次数 —— 不唯一时请带上更多上下文,' +
      '不要退回用 host_exec 拼 sed / PowerShell。' +
      HOST_PATH_NOTE,
    {
      path: z.string().min(1).describe('用户本机文件的绝对路径'),
      oldString: z.string().min(1).describe('要被替换的原文(须在文件中唯一出现)'),
      newString: z.string().describe('替换成的新文本'),
    },
    async ({ path: filePath, oldString, newString }) =>
      fileTool('host_edit', () => editHostFile(filePath, oldString, newString)),
  );

  return server;
}
