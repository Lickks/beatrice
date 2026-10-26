/**
 * AWB 托管 daemon 自己记账:逐条看 SDK 消息,按模型调用把用量追加写进记账文件,
 * Server 节点定时导入(`awb_node/usage_meter.py`)。
 *
 * 以前用量靠桌面在一轮收尾时上报:桌面关着 / 重启 / 断网时结束的一轮整轮丢;goal
 * 这类一跑几小时的长轮要等结束才入账。daemon 不管桌面在不在都在消费 SDK 流,
 * 在这里记就不依赖桌面。
 *
 * 两路来源:
 * - **assistant 消息**:每次 API 调用一条 `message.id`,按内容块拆成多条消息时
 *   共用 id、usage 逐条变大。按 id 记已记过的量,只记增量 —— 一次调用的用量
 *   在流里一出现就入账,长轮里也能实时扣额度。子 agent 的调用 CLI 同样转进流里。
 * - **result 的 `modelUsage`**:CLI 子进程内的累计值,包含流里看不到的调用(压缩、
 *   标题生成这类)。每个 result 和上一个 result 的累计差,减掉期间已经按调用记过
 *   的,剩下的就是看不到的那部分。没有上一个 result 时:全新起的 query 从 0 累计;
 *   resume 起的 query 累计值可能带着上一个进程的量,第一个 result 只定基线。
 *
 * 写盘:每 {@link FLUSH_INTERVAL_MS}、每个 result、会话结束时把攒着的按模型合并成
 * 行追加写。每行一个随机 id,节点按它去重。文件在 operator 自己的 state 目录,
 * 与 agent 同 uid —— 和以前「桌面报多少记多少」是同一个信任级别。
 */
import { appendFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

export const FLUSH_INTERVAL_MS = 20_000;
/** 按调用 id 记已记过的量;只是去重用,留够一轮里的调用数就行。 */
const MAX_TRACKED_CALLS = 4096;

export interface UsageLedgerRow {
  id: string;
  ts: string;
  engineSessionId: string;
  model: string | null;
  input: number;
  output: number;
  cacheRead: number;
  cacheCreate: number;
  costUsd?: number;
  turnGroup: string;
}

interface Tokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheCreate: number;
}

const ZERO: Tokens = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 };
const FIELDS = ['input', 'output', 'cacheRead', 'cacheCreate'] as const;

function n(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

/** 模型 id 去掉网关路由后缀(`[1m]`):流里的消息不带,modelUsage 的 key 带。 */
function normModel(model: unknown): string {
  return typeof model === 'string' ? model.replace(/\[[^\]]*\]\s*$/, '').trim() : '';
}

function add(a: Tokens, b: Tokens): Tokens {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheCreate: a.cacheCreate + b.cacheCreate,
  };
}

function isZero(t: Tokens): boolean {
  return FIELDS.every((f) => t[f] === 0);
}

function fromApiUsage(u: Record<string, unknown>): Tokens {
  return {
    input: n(u.input_tokens),
    output: n(u.output_tokens),
    cacheRead: n(u.cache_read_input_tokens),
    cacheCreate: n(u.cache_creation_input_tokens),
  };
}

function fromModelUsage(u: Record<string, unknown>): Tokens {
  return {
    input: n(u.inputTokens),
    output: n(u.outputTokens),
    cacheRead: n(u.cacheReadInputTokens),
    cacheCreate: n(u.cacheCreationInputTokens),
  };
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** 一个 query(一个 CLI 子进程)的记账状态。 */
export class SessionUsageMeter {
  private engineSessionId: string | null = null;
  private turnGroup: string | null = null;
  private readonly calls = new Map<string, Tokens>();
  private pending = new Map<string, Tokens>();
  private pendingCost = 0;
  private sinceResult = new Map<string, Tokens>();
  private baseline: Map<string, Tokens> | null;
  private baselineCost: number | null;

  constructor(
    private readonly write: (rows: UsageLedgerRow[]) => void,
    opts: { cumulativeStartsAtZero: boolean },
  ) {
    this.baseline = opts.cumulativeStartsAtZero ? new Map() : null;
    this.baselineCost = opts.cumulativeStartsAtZero ? 0 : null;
  }

  /** 收到一条用户输入:之后的调用算新的一轮。 */
  noteTurnStart(): void {
    this.turnGroup = randomUUID();
  }

  observe(message: unknown): void {
    const m = asRecord(message);
    if (!m) return;
    const sid = m.session_id;
    if (typeof sid === 'string' && sid && sid !== this.engineSessionId) {
      // 会话号变了(fork 出新会话):先把旧会话号名下攒的写掉,别记到新的头上。
      this.flush();
      this.engineSessionId = sid;
    }
    if (m.type === 'assistant') this.observeCall(m);
    else if (m.type === 'result') this.observeResult(m);
  }

  flush(): void {
    const rows: UsageLedgerRow[] = [];
    const esid = this.engineSessionId;
    if (!esid) return;
    const ts = new Date().toISOString();
    const turnGroup = this.turnGroup ?? (this.turnGroup = randomUUID());
    for (const [model, t] of this.pending) {
      if (isZero(t)) continue;
      rows.push({ id: randomUUID(), ts, engineSessionId: esid, model: model || null, ...t, turnGroup });
    }
    if (this.pendingCost > 0) {
      if (rows.length === 0) {
        rows.push({ id: randomUUID(), ts, engineSessionId: esid, model: null, ...ZERO, turnGroup });
      }
      rows[0].costUsd = this.pendingCost;
    }
    this.pending = new Map();
    this.pendingCost = 0;
    if (rows.length > 0) this.write(rows);
  }

  private observeCall(m: Record<string, unknown>): void {
    const msg = asRecord(m.message);
    const usage = asRecord(msg?.usage);
    const id = msg?.id;
    if (!msg || !usage || typeof id !== 'string' || !id) return;
    const cur = fromApiUsage(usage);
    const prev = this.calls.get(id) ?? ZERO;
    const delta: Tokens = { ...ZERO };
    const seen: Tokens = { ...ZERO };
    for (const f of FIELDS) {
      delta[f] = Math.max(0, cur[f] - prev[f]);
      seen[f] = Math.max(cur[f], prev[f]);
    }
    this.calls.delete(id);
    this.calls.set(id, seen);
    if (this.calls.size > MAX_TRACKED_CALLS) {
      const oldest = this.calls.keys().next().value;
      if (oldest !== undefined) this.calls.delete(oldest);
    }
    if (isZero(delta)) return;
    const model = normModel(msg.model);
    this.pending.set(model, add(this.pending.get(model) ?? ZERO, delta));
    this.sinceResult.set(model, add(this.sinceResult.get(model) ?? ZERO, delta));
  }

  private observeResult(m: Record<string, unknown>): void {
    const cumulative = new Map<string, Tokens>();
    const modelUsage = asRecord(m.modelUsage);
    for (const [key, raw] of Object.entries(modelUsage ?? {})) {
      const u = asRecord(raw);
      if (!u) continue;
      const model = normModel(key);
      cumulative.set(model, add(cumulative.get(model) ?? ZERO, fromModelUsage(u)));
    }
    const cost = typeof m.total_cost_usd === 'number' && Number.isFinite(m.total_cost_usd) ? m.total_cost_usd : null;

    const base = this.baseline;
    // 任一累计值比基线小 = 子进程换了(累计归零),这一段没有可信基线。
    const reset =
      base !== null &&
      [...base].some(([model, b]) => {
        const c = cumulative.get(model) ?? ZERO;
        return FIELDS.some((f) => c[f] < b[f]);
      });
    if (base !== null && !reset) {
      for (const [model, c] of cumulative) {
        const b = base.get(model) ?? ZERO;
        const seen = this.sinceResult.get(model) ?? ZERO;
        const rest: Tokens = { ...ZERO };
        for (const f of FIELDS) rest[f] = Math.max(0, c[f] - b[f] - seen[f]);
        if (!isZero(rest)) this.pending.set(model, add(this.pending.get(model) ?? ZERO, rest));
      }
      if (cost !== null && this.baselineCost !== null && cost >= this.baselineCost) {
        this.pendingCost += cost - this.baselineCost;
      }
    }
    this.baseline = cumulative;
    this.baselineCost = cost;
    this.sinceResult = new Map();
    this.flush();
  }
}

/** 追加写记账文件。每次「打开-写-关」:节点改名轮转时正在写的这一行落进改名后的文件。 */
export function appendUsageLedger(path: string, rows: UsageLedgerRow[]): void {
  appendFileSync(path, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 });
}
