import { describe, expect, it } from 'vitest';

import { ToolLoopGuard, type ToolLoopGuardVerdict } from './loop-guard.js';

/** 喂一次完整 tool_use → tool_result, 返回 guard 判定。id 唯一即可。 */
function feed(
  guard: ToolLoopGuard,
  id: string,
  name: string,
  input: unknown,
  output: string,
  isError = false,
): ToolLoopGuardVerdict {
  guard.onToolUse(id, name, input);
  return guard.onToolResult(id, output, isError);
}

describe('ToolLoopGuard', () => {
  it.each([6, 20])('detects long stable read rotations with %i distinct calls', (distinct) => {
    const guard = new ToolLoopGuard();
    for (let i = 0; i < 128; i++) {
      const position = i % distinct;
      const verdict = feed(guard, String(i), 'grep', { pattern: `symbol-${position}` }, `file-${position}: match`);
      expect(verdict.kind).toBe(i === 127 ? 'hard' : 'ok');
      if (i === 127) expect(verdict).toMatchObject({ reason: 'rotation', count: 128 });
    }
  });

  it('does not treat changed read results or intervening writes as a stable rotation', () => {
    for (const mode of ['changing-output', 'write', 'new-input'] as const) {
      const guard = new ToolLoopGuard();
      for (let i = 0; i < 512; i++) {
        if (mode === 'write' && i % 64 === 0) {
          expect(feed(guard, `write-${i}`, 'edit', { file: `file-${i}` }, 'updated').kind).toBe('ok');
        }
        const input = { pattern: `symbol-${mode === 'new-input' ? i : i % 20}` };
        const output = `match-${mode === 'changing-output' ? i : i % 20}`;
        expect(feed(guard, `read-${i}`, 'grep', input, output).kind).toBe('ok');
      }
    }
  });

  it('detects a stale search cycle despite occasional output reordering', () => {
    const guard = new ToolLoopGuard();
    let verdict: ToolLoopGuardVerdict = { kind: 'ok' };
    for (let i = 0; i < 128; i++) {
      verdict = feed(guard, String(i), 'find', { pattern: `file-${i % 20}` },
        i % 25 === 0 ? `reordered-${i}` : `match-${i % 20}`);
    }
    expect(verdict).toMatchObject({ kind: 'hard', reason: 'rotation', count: 128 });
  });

  it('does not interrupt investigations regularly discovering new inputs', () => {
    const guard = new ToolLoopGuard();
    for (let i = 0; i < 512; i++) {
      const position = i % 8 === 0 ? `new-${i}` : `known-${i % 20}`;
      expect(feed(guard, String(i), 'grep', { pattern: position }, position).kind).toBe('ok');
    }
  });

  it.each(['write_stdin', 'wait', 'sleep', 'subagent', 'collab:wait'])('keeps %s polling out of loop fingerprints', (name) => {
    const guard = new ToolLoopGuard();
    for (let i = 0; i < 150; i++) {
      expect(feed(guard, String(i), name, { action: 'status' }, 'running').kind).toBe('ok');
    }
  });

  it('does not let collab waits erase ordinary repeated calls', () => {
    const guard = new ToolLoopGuard();
    for (let i = 0; i < 4; i++) {
      expect(feed(guard, `wait-${i}`, 'collab:wait', {
        senderThreadId: 'parent', receiverThreadIds: [],
      }, 'completed')).toEqual({ kind: 'ok' });
      const verdict = feed(guard, `read-${i}`, 'read', { path: 'same.ts' }, 'unchanged');
      if (i < 3) expect(verdict.kind).toBe('ok');
      else expect(verdict).toMatchObject({ kind: 'hard', reason: 'consecutive', count: 4 });
    }
  });

  it.each(['collab:spawnAgent', 'collab:sendInput', 'collab:resumeAgent', 'collab:closeAgent'])(
    'still detects repeated non-wait collaboration calls: %s', (name) => {
      const guard = new ToolLoopGuard();
      let verdict: ToolLoopGuardVerdict = { kind: 'ok' };
      for (let i = 0; i < 4; i++) {
        verdict = feed(guard, String(i), name, { senderThreadId: 'parent', receiverThreadIds: ['child'] }, 'completed');
      }
      expect(verdict).toMatchObject({ kind: 'hard', reason: 'consecutive', count: 4 });
    },
  );

  it('resets long read evidence on a new turn', () => {
    const guard = new ToolLoopGuard();
    for (let turn = 0; turn < 3; turn++) {
      guard.resetTurn();
      for (let i = 0; i < 100; i++) {
        expect(feed(guard, `${turn}-${i}`, 'find', { pattern: `file-${i % 20}` }, `file-${i % 20}`).kind).toBe('ok');
      }
    }
  });

  it.each(['exec', 'Bash', 'bash'])('keeps successful log-tail polling alive through %s', (name) => {
    const guard = new ToolLoopGuard();
    const script = 'tail -8 /tmp/unit-gate.log; tail -5 /tmp/publish-gate.log';
    // Sanitized shape from a completed quota-fix task waiting on the unit gate.
    const command = name === 'exec' ? `/bin/zsh -lc '${script}'` : script;
    for (let i = 0; i < 150; i++) {
      expect(feed(guard, String(i), name, { command }, 'another unit gate is running').kind).toBe('ok');
    }
  });

  it.each([
    ['powershell', String.raw`Get-Content -Tail 8 C:\logs\gate.log`],
    ['powershell', String.raw`Get-Content -LiteralPath 'C:\Build Logs\gate.log' -Tail 8`],
    ['exec', String.raw`Get-Content -Tail 8 -Path C:\logs\gate.log; Get-Content C:\logs\other.log -Tail 5`],
    ['exec', String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -Command "Get-Content -Tail 8 C:\logs\gate.log"`],
    ['exec', String.raw`"C:\Program Files\PowerShell\7\pwsh.exe" -Command "get-content -literalpath C:\logs\gate.log -tail 8"`],
  ])('keeps Windows log polling alive through %s', (name, command) => {
    const guard = new ToolLoopGuard();
    for (let i = 0; i < 150; i++) {
      expect(feed(guard, String(i), name, { command }, 'waiting for test gate').kind).toBe('ok');
    }
  });

  it.each([
    String.raw`Get-Content C:\src\source.ts -Tail 8`,
    String.raw`Get-Content C:\logs\gate.log`,
    String.raw`Get-Content C:\logs\gate.log -Tail 8; npm test`,
    String.raw`Get-Content C:\logs\gate.log -Tail 8 > C:\logs\out.log`,
    String.raw`Get-Content "$env:TEMP\gate.log" -Tail 8`,
    String.raw`Get-Content C:\logs\gate.log -Tail 8 | Select-String failed`,
  ])('does not exempt ambiguous or mixed PowerShell: %s', (command) => {
    const guard = new ToolLoopGuard();
    let verdict: ToolLoopGuardVerdict = { kind: 'ok' };
    for (let i = 0; i < 4; i++) verdict = feed(guard, String(i), 'powershell', { command }, 'unchanged');
    expect(verdict.kind).toBe('hard');
  });

  it('keeps failing PowerShell log reads in the repeat detector', () => {
    const guard = new ToolLoopGuard();
    let verdict: ToolLoopGuardVerdict = { kind: 'ok' };
    for (let i = 0; i < 4; i++) verdict = feed(guard, String(i), 'powershell',
      { command: String.raw`Get-Content C:\logs\gate.log -Tail 8` }, 'file not found', true);
    expect(verdict.kind).toBe('hard');
  });

  it.each([
    'tail -8 source.ts',
    'tail -8 /tmp/gate.log; npm test',
    'tail -8 /tmp/gate.log > /tmp/output.log',
    'tail -8 $(pwd)/gate.log',
    'tail -8 /tmp/gate.log | grep failed',
  ])('does not exempt an ambiguous or mixed shell command: %s', (command) => {
    const guard = new ToolLoopGuard();
    let verdict: ToolLoopGuardVerdict = { kind: 'ok' };
    for (let i = 0; i < 4; i++) verdict = feed(guard, String(i), 'exec', { command }, 'unchanged');
    expect(verdict.kind).toBe('hard');
  });

  it('does not exempt failing log polls or erase ordinary loops between successful polls', () => {
    const failed = new ToolLoopGuard();
    const ordinary = new ToolLoopGuard();
    for (let i = 0; i < 4; i++) {
      const failure = feed(failed, String(i), 'bash', { command: 'tail -8 /tmp/gate.log' }, 'not found', true);
      const read = feed(ordinary, `read-${i}`, 'read', { path: 'source.ts' }, 'same source');
      expect(failure.kind).toBe(i === 3 ? 'hard' : 'ok');
      expect(read.kind).toBe(i === 3 ? 'hard' : 'ok');
      expect(feed(ordinary, `poll-${i}`, 'exec', { command: 'tail -8 /tmp/gate.log' }, 'waiting').kind).toBe('ok');
    }
  });

  // ── 第 1 层: 连续 name+input+output 完全相同 ──────────────────────────────
  it('在连续完全相同达到阈值时判 consecutive', () => {
    const g = new ToolLoopGuard(); // consecutiveLimit 默认 4
    for (let i = 0; i < 3; i += 1) {
      expect(feed(g, `id${i}`, 'Bash', { cmd: 'ls' }, 'out').kind).toBe('ok');
    }
    expect(feed(g, 'id3', 'Bash', { cmd: 'ls' }, 'out')).toMatchObject({
      kind: 'hard',
      reason: 'consecutive',
      toolName: 'Bash',
      count: 4,
    });
  });

  it('output 每次都变时不算 consecutive(窗口未满前放行)', () => {
    const g = new ToolLoopGuard();
    for (let i = 0; i < 5; i += 1) {
      expect(feed(g, `id${i}`, 'Bash', { cmd: 'date' }, `out-${i}`).kind).toBe('ok');
    }
  });

  // ── 第 2 层: name+input 滑动窗口多样性坍缩 ────────────────────────────────
  it('同 name+input 但 output 一直变, 窗口填满后判 pingpong(对应图里输出易变的重复)', () => {
    const g = new ToolLoopGuard(); // windowSize 12, distinct<=2
    for (let i = 0; i < 12; i += 1) {
      const v = feed(g, `id${i}`, 'Bash', { cmd: 'p4 status' }, `changelist-${i}`);
      if (i < 11) expect(v.kind).toBe('ok');
      else expect(v).toMatchObject({ kind: 'hard', reason: 'pingpong', count: 12 });
    }
  });

  it('ABAB 交替调用(两种 name+input 来回打转)判 pingpong', () => {
    const g = new ToolLoopGuard();
    for (let i = 0; i < 12; i += 1) {
      const isA = i % 2 === 0;
      const v = feed(
        g,
        `id${i}`,
        'Bash',
        isA ? { cmd: 'python run.py' } : { cmd: 'p4 sync' },
        `o${i}`,
      );
      if (i < 11) expect(v.kind).toBe('ok');
      else expect(v).toMatchObject({ kind: 'hard', reason: 'pingpong' });
    }
  });

  // ── 第 3 层: 长窗口轮转(ABCD…) ───────────────────────────────────────────
  it('4 个不同调用轮转(ABCDABCD…)在轮转窗口填满时判 rotation(对应 grok 4-Grep 实锤)', () => {
    const g = new ToolLoopGuard(); // rotationWindowSize 16, rotationDistinct<=4
    const cmds = ['grep -R a', 'grep -R b', 'grep -R c', 'grep -R d'];
    for (let i = 0; i < 16; i += 1) {
      const v = feed(g, `id${i}`, 'Grep', { pattern: cmds[i % 4] }, `hits-${i}`);
      if (i < 15) expect(v.kind).toBe('ok');
      else expect(v).toMatchObject({ kind: 'hard', reason: 'rotation', count: 16, toolName: 'Grep' });
    }
  });

  it('3 个不同调用轮转同样被 rotation 层捕获', () => {
    const g = new ToolLoopGuard();
    for (let i = 0; i < 16; i += 1) {
      const v = feed(g, `id${i}`, 'Bash', { cmd: `check-${i % 3}` }, `o${i}`);
      if (i < 15) expect(v.kind).toBe('ok');
      else expect(v).toMatchObject({ kind: 'hard', reason: 'rotation' });
    }
  });

  it('5 个不同调用轮转不判 rotation(distinct 超过上限,留给更长证据)', () => {
    const g = new ToolLoopGuard();
    for (let i = 0; i < 40; i += 1) {
      expect(feed(g, `id${i}`, 'Bash', { cmd: `probe-${i % 5}` }, `o${i}`).kind).toBe('ok');
    }
  });

  it('轮转中途出现新调用会把窗口 distinct 顶出上限,不误判', () => {
    const g = new ToolLoopGuard();
    for (let i = 0; i < 48; i += 1) {
      // 每 8 次插入一个全新 input:任何 16 连续窗口 distinct ≥ 5
      const input = i % 8 === 7 ? { cmd: `novel-${i}` } : { cmd: `fix-${i % 4}` };
      expect(feed(g, `id${i}`, 'Bash', input, `o${i}`).kind).toBe('ok');
    }
  });

  // ── 合法长 turn / 原生轮询工具 ───────────────────────────────────────────
  it('TaskOutput 状态长期不变仍放行,不会被通用重复判据中断', () => {
    const g = new ToolLoopGuard();
    for (let i = 0; i < 250; i += 1) {
      expect(
        feed(
          g,
          `id${i}`,
          'TaskOutput',
          { task_id: 'task-1', block: true, timeout: 30_000 },
          'still running',
        ).kind,
      ).toBe('ok');
    }
  });

  it('TaskOutput 不会隐藏穿插在轮询之间的连续普通工具循环', () => {
    const g = new ToolLoopGuard();
    for (let i = 0; i < 4; i += 1) {
      const ordinary = feed(g, `bash-${i}`, 'Bash', { cmd: 'ls' }, 'same');
      if (i < 3) expect(ordinary.kind).toBe('ok');
      else expect(ordinary).toMatchObject({ kind: 'hard', reason: 'consecutive' });

      expect(
        feed(
          g,
          `poll-${i}`,
          'TaskOutput',
          { task_id: 'task-1', block: true, timeout: 30_000 },
          'still running',
        ).kind,
      ).toBe('ok');
    }
  });

  it('TaskOutput 不会隐藏穿插在轮询之间的 ABAB 普通工具循环', () => {
    const g = new ToolLoopGuard();
    for (let i = 0; i < 12; i += 1) {
      const ordinary = feed(
        g,
        `ordinary-${i}`,
        'Bash',
        i % 2 === 0 ? { cmd: 'python run.py' } : { cmd: 'p4 sync' },
        `output-${i}`,
      );
      if (i < 11) expect(ordinary.kind).toBe('ok');
      else expect(ordinary).toMatchObject({ kind: 'hard', reason: 'pingpong' });

      expect(
        feed(
          g,
          `poll-${i}`,
          'TaskOutput',
          { task_id: 'task-1', block: true, timeout: 30_000 },
          'still running',
        ).kind,
      ).toBe('ok');
    }
  });

  it('三十三项固定序列不会被有限窗口冒充为通用硬上限', () => {
    const g = new ToolLoopGuard();
    for (let i = 0; i < 198; i += 1) {
      const position = i % 33;
      expect(
        feed(
          g,
          `id${i}`,
          'Read',
          { file: `project-${position}.json` },
          `stable-${position}`,
        ).kind,
      ).toBe('ok');
    }
  });

  it('参数持续变化时即使结果高度重复也不判 hard', () => {
    const g = new ToolLoopGuard();
    for (let i = 0; i < 250; i += 1) {
      expect(feed(g, `id${i}`, 'Read', { file: `missing-${i}.ts` }, 'not found').kind).toBe('ok');
    }
  });

  it('参数持续变化且结果为空或纯空白时也不判 hard', () => {
    const g = new ToolLoopGuard();
    for (let i = 0; i < 250; i += 1) {
      const output = i % 2 === 0 ? '' : '   ';
      expect(feed(g, `id${i}`, 'Write', { file: `f${i}.ts` }, output).kind).toBe('ok');
    }
  });

  // ── 配对 / 放行 ───────────────────────────────────────────────────────────
  it('没配到 tool_use 的孤立 result 直接放行', () => {
    const g = new ToolLoopGuard();
    expect(g.onToolResult('orphan', 'out').kind).toBe('ok');
  });

  it('半信息 tool_use(name 非 string)不缓存, result 配不到即放行', () => {
    const g = new ToolLoopGuard({ consecutiveLimit: 2 });
    for (let i = 0; i < 5; i += 1) {
      g.onToolUse(`id${i}`, undefined, { cmd: 'ls' });
      expect(g.onToolResult(`id${i}`, 'out').kind).toBe('ok');
    }
  });

  // ── reset ─────────────────────────────────────────────────────────────────
  it('resetTurn 清空全部计数', () => {
    const g = new ToolLoopGuard({ consecutiveLimit: 3 });
    feed(g, 'a0', 'Bash', { cmd: 'ls' }, 'o');
    feed(g, 'a1', 'Bash', { cmd: 'ls' }, 'o'); // streak 到 2

    g.resetTurn();

    expect(feed(g, 'b0', 'Bash', { cmd: 'ls' }, 'o').kind).toBe('ok'); // streak 重新从 1
    expect(feed(g, 'b1', 'Bash', { cmd: 'ls' }, 'o').kind).toBe('ok'); // 2
    expect(feed(g, 'b2', 'Bash', { cmd: 'ls' }, 'o')).toMatchObject({
      kind: 'hard',
      reason: 'consecutive',
    });
  });
});
