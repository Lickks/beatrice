/**
 * 执行日志（照 Multica execution-log-section + issue-runs-dialog）：
 * 进行中的运行在上，历史收在「显示历史运行（N）」下（最近一次运行失败时默认展开）；每行：数字员工、触发来源、状态、时间、失败原因。
 * 停止任何成员都能按（ADR-0007，公开留痕）；失败 / 取消的可重试；「查看记录」打开执行记录弹窗。
 * 最近一次运行失败时，任务标题下方显示红色状态条（FailedRunBanner）。
 *
 * 执行记录弹窗（照 Multica task-transcript）：头部状态胶囊 + 员工 · 触发来源，开始时间 · 耗时 · 事件数，
 * 筛选 / 最新在前 / 复制全部，下方按事件类型着色的时间轴。正文复用 Solo 会话页的组件：
 * 工具调用走 AgentActionRow（团队工具 call_tool 拆成「查看任务 UX-16」这样的人话），思考走 ThinkingCard（默认折叠），
 * 文字走 TeamMarkdown。失败运行顶部只放一个错误块（原因、处理建议、重试），事件里同一段报错不再重复。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { AlertCircle, ArrowDownUp, Check, ChevronDown, ChevronRight, Copy, ListFilter, RotateCcw, ScrollText, Square, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';

import { AgentActionRow } from '@/components/chat/AgentActionRow';
import { ThinkingCard } from '@/components/chat/ThinkingCard';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { ErrorNotice } from '@/components/ui/error-notice';
import type { ChatMessage } from '@/lib/makerChatStore';
import { formatSessionDuration } from '@/lib/sessionDurationFormat';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { decodeTeamError, teamApi } from '../../api';
import { useTeamEvents } from '../../events';
import { TeamMarkdown } from '../mentions';
import { ActorAvatar } from '../pickers';
import { ACTIVE_RUN_STATUSES, type TeamRun, type TeamRunMessage } from '../types';

function when(run: TeamRun, locale: string): string {
  const iso = run.completed_at ?? run.started_at ?? run.created_at;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function isActiveRun(run: TeamRun): boolean {
  return ACTIVE_RUN_STATUSES.includes(run.status);
}

/** 最近一次运行失败、且没有在跑的运行时返回它（标题下红条、执行日志默认展开历史都看它） */
export function latestFailedRun(runs: TeamRun[]): TeamRun | null {
  if (runs.some(isActiveRun)) return null;
  const latest = [...runs].sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
  return latest?.status === 'failed' ? latest : null;
}

/** 失败原因的人话 + 原因码（agent_error.xxx 只露出 xxx） */
function useFailure() {
  const { t } = useTranslation('teamRuns');
  return (reason: string | null) => {
    const code = reason ?? 'agent_error.unknown';
    return {
      code: code.replace(/^agent_error\./, ''),
      label: t(`failure.${code}`, { defaultValue: code }),
      hint: t(`failureHint.${code}`, { defaultValue: '' }),
    };
  };
}

function useRunAction(onChanged: () => void) {
  const [error, setError] = useState<string | null>(null);
  const call = async (path: string) => {
    try {
      await teamApi.post(path);
      setError(null);
      onChanged();
      return true;
    } catch (e) {
      setError(decodeTeamError(e).message);
      return false;
    }
  };
  return { error, call };
}

const LINK_BUTTON = 'flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 hover:bg-[var(--surface-hover)]';

/** 运行耗时（还在跑的算到现在；没开始的不算） */
function runDuration(run: TeamRun): number | null {
  const start = Date.parse(run.started_at ?? '');
  if (Number.isNaN(start)) return null;
  const end = run.completed_at ? Date.parse(run.completed_at) : Date.now();
  return Number.isNaN(end) ? null : Math.max(0, end - start);
}

function RunRow({
  run,
  onTranscript,
  onChanged,
}: {
  run: TeamRun;
  onTranscript: (run: TeamRun) => void;
  onChanged: () => void;
}) {
  const { t, i18n } = useTranslation('teamRuns');
  const { t: tc } = useTranslation();
  const dialog = useOptionalConfirmDialog();
  const failure = useFailure();
  const { error, call } = useRunAction(onChanged);
  const active = isActiveRun(run);
  const retryable = run.status === 'failed' || run.status === 'cancelled';
  const failed = run.status === 'failed' ? failure(run.failure_reason) : null;
  const took = runDuration(run);
  return (
    <div className="group py-1.5" data-run-id={run.id} data-run-status={run.status}>
      <div className="flex items-center gap-2 text-xs">
        <ActorAvatar name={run.employee_name} type="employee" id={run.employee_id} working={run.status === 'running'} />
        <span className="min-w-0 flex-1 truncate">
          <span className="font-medium">{run.employee_name}</span>
          <span className="text-[var(--text-secondary)]"> · {t(`trigger.${run.trigger_source}`, { defaultValue: run.trigger_source })}</span>
        </span>
        <span
          className={cn(
            'shrink-0',
            run.status === 'failed' ? 'text-[var(--error-fg)]' : active ? 'text-[var(--text-primary)]' : 'text-[var(--text-secondary)]',
          )}
        >
          {t(`status.${run.status}`, { defaultValue: run.status })}
        </span>
      </div>
      {/* 时间、失败原因、操作各占一行，窄栏里也不在词中间折行 */}
      <div className="truncate pl-6 text-xs text-[var(--text-secondary)]">
        {when(run, i18n.language)}
        {took != null && ` · ${t('meta.took', { duration: formatSessionDuration(took, tc) })}`}
        {run.status === 'cancelled' && run.cancelled_by_name ? ` · ${t('cancelledBy', { name: run.cancelled_by_name })}` : ''}
      </div>
      {failed && (
        <div className="pl-6 text-xs text-[var(--error-fg)]" title={failed.code}>
          {failed.label}
        </div>
      )}
      <div className="-ml-1 flex flex-wrap items-center gap-x-1 pl-6 text-xs text-[var(--text-secondary)]">
        {active && (
          <button
            type="button"
            aria-label={t('stop')}
            title={t('stop')}
            className={LINK_BUTTON}
            onClick={async () => {
              const ok = dialog
                ? await dialog.confirm({
                    title: t('stopTitle'),
                    description: t('stopDescription', { name: run.employee_name }),
                    confirmText: t('stop'),
                    confirmVariant: 'destructive',
                  })
                : true;
              if (ok) void call(`/team/v1/runs/${run.id}/cancel`);
            }}
          >
            <Square className="h-3 w-3" />
            {t('stop')}
          </button>
        )}
        <button type="button" aria-label={t('transcript')} className={LINK_BUTTON} onClick={() => onTranscript(run)}>
          <ScrollText className="h-3 w-3" />
          {t('transcript')}
        </button>
        {retryable && (
          <button type="button" aria-label={t('retry')} className={LINK_BUTTON} onClick={() => void call(`/team/v1/runs/${run.id}/retry`)}>
            <RotateCcw className="h-3 w-3" />
            {t('retry')}
          </button>
        )}
      </div>
      {error && <div className="pl-6 text-xs text-[var(--error-fg)]">{error}</div>}
    </div>
  );
}

const newestFirstOrder = (a: TeamRun, b: TeamRun) => b.created_at.localeCompare(a.created_at);

/**
 * 进行中的运行和最近一次运行直接平铺（看日志不用先点开），更早的收在「显示历史运行（N）」下，展开后变「收起历史运行」。
 */
export function ExecutionLog({ runs, onChanged }: { runs: TeamRun[]; onChanged: () => void }) {
  const { t } = useTranslation('teamRuns');
  const [showHistory, setShowHistory] = useState(false);
  const [transcript, setTranscript] = useState<TeamRun | null>(null);
  const active = runs.filter(isActiveRun).sort(newestFirstOrder);
  const ended = runs.filter((r) => !isActiveRun(r)).sort(newestFirstOrder);
  const shown = active.length ? active : ended.slice(0, 1);
  const past = active.length ? ended : ended.slice(1);
  return (
    <section className="border-t border-[var(--border-default)] px-4 py-3" aria-label={t('title')}>
      <h2 className="mb-1 text-xs font-medium text-[var(--text-secondary)]">{t('title')}</h2>
      {runs.length === 0 && <p className="text-xs text-[var(--text-secondary)]">{t('empty')}</p>}
      {shown.map((r) => (
        <RunRow key={r.id} run={r} onTranscript={setTranscript} onChanged={onChanged} />
      ))}
      {past.length > 0 && (
        <>
          <button
            type="button"
            aria-expanded={showHistory}
            className="flex items-center gap-1 py-1 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            onClick={() => setShowHistory((v) => !v)}
          >
            {showHistory ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
            {showHistory ? t('hideHistory') : t('history', { count: past.length })}
          </button>
          {showHistory && past.map((r) => <RunRow key={r.id} run={r} onTranscript={setTranscript} onChanged={onChanged} />)}
        </>
      )}
      <RunTranscriptDialog run={transcript} onClose={() => setTranscript(null)} onChanged={onChanged} />
    </section>
  );
}

/**
 * 任务标题下方的失败卡片（和 Solo 输入框上方的错误卡片同一个 ErrorNotice）：原因人话 + 处理建议，
 * 「查看记录」「重试」，报错原文收在「错误详情」里。
 */
export function FailedRunBanner({ runs, onChanged }: { runs: TeamRun[]; onChanged: () => void }) {
  const { t } = useTranslation('teamRuns');
  const failure = useFailure();
  const [transcript, setTranscript] = useState<TeamRun | null>(null);
  const { error, call } = useRunAction(onChanged);
  const run = latestFailedRun(runs);
  if (!run) return null;
  const f = failure(run.failure_reason);
  return (
    <>
      <ErrorNotice
        role="alert"
        data-failed-run={run.id}
        className="mt-2"
        message={<span title={f.code}>{t('failedBanner', { name: run.employee_name, reason: f.label })}</span>}
        description={
          <>
            {f.hint}
            {/* 原因码给排查用：放在建议后面、弱化显示（悬停原因也能看到） */}
            <span className="ml-1 font-mono text-[11px] text-[var(--text-tertiary)]">{f.code}</span>
            {error && <span className="ml-2 text-[var(--error-fg)]">{error}</span>}
          </>
        }
        details={run.error ?? undefined}
        actions={
          <>
            <Button size="sm" compact tone="quiet" onClick={() => setTranscript(run)}>
              <ScrollText size={12} />
              {t('transcript')}
            </Button>
            <Button size="sm" compact tone="quiet" onClick={() => void call(`/team/v1/runs/${run.id}/retry`)}>
              <RotateCcw size={12} />
              {t('retry')}
            </Button>
          </>
        }
      />
      <RunTranscriptDialog run={transcript} onClose={() => setTranscript(null)} onChanged={onChanged} />
    </>
  );
}

/**
 * 属性栏收起时标题下属性条最右边的运行 chip：最近一次运行（有在跑的取在跑的）的状态 · 耗时 · 查看记录，点了打开执行记录；
 * 失败时红色「运行失败」，旁边「重试」。
 */
export function LatestRunChip({ runs, onChanged }: { runs: TeamRun[]; onChanged: () => void }) {
  const { t } = useTranslation('teamRuns');
  const { t: tc } = useTranslation();
  const [transcript, setTranscript] = useState<TeamRun | null>(null);
  const { error, call } = useRunAction(onChanged);
  const run = runs.filter(isActiveRun).sort(newestFirstOrder)[0] ?? [...runs].sort(newestFirstOrder)[0];
  if (!run) return null;
  const failed = run.status === 'failed';
  const took = runDuration(run);
  return (
    <span
      className={cn(
        'flex h-6 min-w-0 shrink items-center rounded-full border px-1 text-xs',
        failed
          ? 'border-transparent bg-[var(--error-bg)] text-[var(--error-fg)]'
          : 'border-[var(--border-default)] text-[var(--text-secondary)]',
      )}
      data-latest-run={run.status}
      title={error ?? undefined}
    >
      <button
        type="button"
        className="flex min-w-0 items-center gap-1 rounded-full px-1 hover:text-[var(--text-primary)]"
        onClick={() => setTranscript(run)}
      >
        {failed ? (
          <AlertCircle className="h-3.5 w-3.5 shrink-0" />
        ) : run.status === 'completed' ? (
          <Check className="h-3.5 w-3.5 shrink-0 text-[var(--diff-add-fg)]" />
        ) : run.status === 'running' ? (
          <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-[var(--diff-add-fg)]" aria-hidden />
        ) : null}
        <span className="truncate">
          {failed ? t('failedTag') : t(`status.${run.status}`, { defaultValue: run.status })}
          {!failed && took != null && ` · ${formatSessionDuration(took, tc)}`}
          {!failed && ` · ${t('transcript')}`}
        </span>
      </button>
      {failed && (
        <button
          type="button"
          className="flex shrink-0 items-center gap-0.5 rounded-full px-1 hover:underline"
          onClick={() => void call(`/team/v1/runs/${run.id}/retry`)}
        >
          · {t('retry')}
        </button>
      )}
      <RunTranscriptDialog run={transcript} onClose={() => setTranscript(null)} onChanged={onChanged} />
    </span>
  );
}

// ---------------------------------------------------------------------------
// 执行记录：消息 → 事件
// ---------------------------------------------------------------------------

export type TranscriptKind = 'tool' | 'thinking' | 'text' | 'error';

export interface TranscriptItem {
  seq: number;
  kind: TranscriptKind;
  at?: string;
  toolName?: string;
  input?: unknown;
  output?: string | null;
  content?: string;
  /** 团队工具：结果显示人话摘要，原始数据收在「查看原始数据」 */
  team?: boolean;
}

const TEAM_CALL_TOOL = new Set(['mcp__beatrice_team__call_tool', 'mcp:beatrice_team:call_tool']);
const TEAM_LIST_TOOLS = new Set(['mcp__beatrice_team__list_tools', 'mcp:beatrice_team:list_tools']);
/** 团队工具参数里拿来当「关键参数」的字段，按顺序取第一个可读的（UUID 不算可读） */
const KEY_ARGS = ['issue_id', 'query', 'status', 'name', 'title', 'label', 'project_id', 'employee_id', 'category'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-/i;

function record(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** 团队工具名（issue_comment_add）→「添加任务评论」：整名有专门说法用它，否则末词是动作、前面是对象 */
export function teamToolLabel(name: string, t: TFunction): string {
  const whole = t(`teamTool.name.${name}`, { defaultValue: '' });
  if (whole) return whole;
  const words = name.split('_');
  const verb = words.length > 1 ? t(`teamTool.verb.${words.at(-1)}`, { defaultValue: '' }) : '';
  if (!verb) return name.replace(/_/g, ' ');
  const noun = words
    .slice(0, -1)
    .map((w) => t(`teamTool.noun.${w}`, { defaultValue: w }))
    .join(t('teamTool.joiner', { defaultValue: '' }));
  return t('teamTool.phrase', { verb, noun });
}

/**
 * 引擎原始工具名 → Solo 的 AgentActionRow 认得的形态：
 * Codex 的 shell → exec、`server.tool` → `mcp:server:tool`；团队 MCP 的 call_tool 拆开成
 * `mcp__团队__查看任务 UX-16`（行上显示「调用 团队 · 查看任务 UX-16」），输入换成真正的参数。
 */
export function normalizeTool(tool: string, input: unknown, t: TFunction): { toolName: string; input: unknown; team?: boolean } {
  let name = tool;
  if (name === 'shell') name = 'exec';
  else if (/^[\w-]+\.[\w.-]+$/.test(name) && !name.startsWith('mcp')) name = `mcp:${name.replace('.', ':')}`;
  const server = t('teamServer');
  const inp = record(input);
  if (TEAM_LIST_TOOLS.has(name)) return { toolName: `mcp__${server}__${t('teamTool.listTools')}`, input };
  if (TEAM_CALL_TOOL.has(name) && typeof inp?.name === 'string') {
    const args = record(inp.args) ?? {};
    const key = KEY_ARGS.map((k) => args[k]).find((v): v is string => typeof v === 'string' && Boolean(v) && !UUID_RE.test(v));
    const label = teamToolLabel(inp.name, t) + (key ? ` ${key.length > 40 ? `${key.slice(0, 40)}…` : key}` : '');
    return { toolName: `mcp__${server}__${label}`, input: args, team: true };
  }
  return { toolName: name, input };
}

const shortId = (v: string) => (v.length > 20 ? `${v.slice(0, 12)}…` : v);

/** 团队工具的返回（整条服务端记录的 JSON）→ 一句人话：「完成 · UX-16」「返回 3 条」「失败：…」 */
export function summarizeTeamResult(output: string, t: TFunction): string {
  let v: unknown;
  try {
    v = JSON.parse(output);
    // MCP 原样包装：[{type:'text', text:'{...}'}]
    if (Array.isArray(v) && v.length && v.every((x) => record(x)?.type === 'text')) {
      v = JSON.parse(v.map((x) => String((x as { text?: unknown }).text ?? '')).join(''));
    }
  } catch {
    return output.length > 200 ? `${output.slice(0, 200)}…` : output;
  }
  const o = record(v);
  if (o?.ok === false) return t('teamTool.result.failed', { error: String(o.error ?? o.code ?? '') });
  const body = o && 'data' in o ? o.data : v;
  const b = record(body);
  const list = Array.isArray(body) ? body : b ? Object.values(b).find(Array.isArray) : undefined;
  const key = b ? ['identifier', 'title', 'name', 'id'].map((k) => b[k]).find((x): x is string => typeof x === 'string' && Boolean(x)) : undefined;
  if (key) return t('teamTool.result.done', { key: shortId(key) });
  if (list) return t('teamTool.result.list', { count: list.length });
  return t('teamTool.result.ok');
}

const pretty = (v: unknown) => {
  if (v == null) return '';
  if (typeof v !== 'string') return JSON.stringify(v, null, 2);
  try {
    return JSON.stringify(JSON.parse(v), null, 2);
  } catch {
    return v;
  }
};

const norm = (s: string | null | undefined) => (s ?? '').trim();

/**
 * 原始消息 → 事件：tool_use 和同 call_id 的 tool_result 合成一行；
 * 和运行报错（run.error）或别的报错同一段文字的「文本」「错误」不再重复出现；
 * 最终输出不在事件里时补在最后（不再在底部另开一块）。
 */
export function buildTranscript(messages: TeamRunMessage[], run: TeamRun | null, t: TFunction): TranscriptItem[] {
  const out: TranscriptItem[] = [];
  const byCall = new Map<string, TranscriptItem>();
  const runError = norm(run?.error);
  const errors = new Set<string>(runError ? [runError] : []);
  for (const m of messages) if (m.type === 'error' && norm(m.content)) errors.add(norm(m.content));
  const shownErrors = new Set<string>();
  for (const m of [...messages].sort((a, b) => a.seq - b.seq)) {
    const at = m.created_at;
    if (m.type === 'tool_use') {
      const item: TranscriptItem = { seq: m.seq, kind: 'tool', at, ...normalizeTool(m.tool ?? '', m.input, t) };
      if (m.call_id) byCall.set(m.call_id, item);
      out.push(item);
    } else if (m.type === 'tool_result') {
      const owner = m.call_id ? byCall.get(m.call_id) : undefined;
      if (owner) owner.output = m.output ?? '';
      else out.push({ seq: m.seq, kind: 'tool', at, toolName: m.tool || 'tool_result', input: null, output: m.output ?? '' });
    } else if (m.type === 'error') {
      const text = norm(m.content);
      if (!text || text === runError || shownErrors.has(text)) continue;
      shownErrors.add(text);
      out.push({ seq: m.seq, kind: 'error', at, content: text });
    } else if (m.type === 'thinking') {
      if (norm(m.content)) out.push({ seq: m.seq, kind: 'thinking', at, content: m.content ?? '' });
    } else if (norm(m.content) && !errors.has(norm(m.content))) {
      out.push({ seq: m.seq, kind: 'text', at, content: m.content ?? '' });
    }
  }
  const result = norm(run?.result_output);
  if (result && !out.some((i) => i.kind === 'text' && norm(i.content) === result)) {
    out.push({ seq: (out.at(-1)?.seq ?? 0) + 1, kind: 'text', at: run?.completed_at ?? undefined, content: result });
  }
  return out;
}

function itemText(item: TranscriptItem): string {
  if (item.kind !== 'tool') return item.content ?? '';
  const input = item.input == null ? '' : typeof item.input === 'string' ? item.input : JSON.stringify(item.input, null, 2);
  return [item.toolName, input, item.output].filter(Boolean).join('\n');
}

const KIND_TONE: Record<TranscriptKind, string> = {
  tool: 'bg-[var(--info-700)] opacity-60',
  thinking: 'bg-[var(--text-disabled)] opacity-50',
  text: 'bg-[var(--diff-add-fg)] opacity-70',
  error: 'bg-[var(--error-fg)]',
};

const time = (iso?: string) => {
  const ms = iso ? Date.parse(iso) : NaN;
  return Number.isNaN(ms) ? null : ms;
};

const KIND_BADGE: Record<TranscriptKind, string> = {
  tool: 'bg-[color-mix(in_srgb,var(--info-700)_14%,transparent)] text-[var(--info-700)]',
  thinking: 'bg-[var(--surface-chip)] text-[var(--text-secondary)]',
  text: 'bg-[color-mix(in_srgb,var(--diff-add-fg)_16%,transparent)] text-[var(--diff-add-fg)]',
  error: 'bg-[var(--error-bg)] text-[var(--error-fg)]',
};

type Filter = 'all' | 'tools' | 'errors';

function TranscriptRow({
  item,
  index,
  blockKey,
  active,
  nextAt,
}: {
  item: TranscriptItem;
  /** 第几个事件（从 1 连续编号，和头部「N 个事件」对得上） */
  index: number;
  /** 这次打开弹窗的前缀：思考块每次打开都从折叠开始 */
  blockKey: string;
  active: boolean;
  nextAt?: string;
}) {
  const { t, i18n } = useTranslation('teamRuns');
  const [open, setOpen] = useState(false);
  const start = time(item.at);
  const end = time(nextAt);
  const body = (() => {
    if (item.kind === 'tool') {
      const message = { clientId: `${blockKey}:${item.seq}`, role: 'tool_use', content: '', toolName: item.toolName, toolInput: item.input } as ChatMessage;
      const result = item.output == null ? undefined : item.team ? summarizeTeamResult(item.output, t) : item.output;
      return (
        <div
          // 行展开时（AgentActionRow 自己管展开）下面才露出「查看原始数据」
          onClick={(e) => {
            const btn = (e.target as Element).closest('button[aria-expanded]');
            if (btn && !btn.closest('details')) setOpen(btn.getAttribute('aria-expanded') !== 'true');
          }}
        >
          <AgentActionRow message={message} toolResult={result} showRawCommand status={item.output == null && active ? 'running' : 'done'} />
          {item.team && open && (
            <details className="mx-2 mb-1 text-xs text-[var(--text-secondary)]" data-raw>
              <summary className="cursor-pointer select-none py-0.5 hover:text-[var(--text-primary)]">{t('rawData')}</summary>
              <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md bg-[var(--surface-chip)] p-2 font-mono text-[11px]">
                {[pretty(item.input), pretty(item.output)].filter(Boolean).join('\n\n')}
              </pre>
            </details>
          )}
        </div>
      );
    }
    if (item.kind === 'thinking') {
      return (
        <ThinkingCard
          blockKey={`${blockKey}:${item.seq}`}
          content={item.content ?? ''}
          durationMs={start != null && end != null ? Math.max(0, end - start) : undefined}
        />
      );
    }
    if (item.kind === 'error') {
      return <p className="whitespace-pre-wrap break-words px-2 text-sm text-[var(--error-fg)]">{item.content}</p>;
    }
    return (
      <div className="px-2 [&>div]:text-15 [&>div]:leading-[1.6]">
        <TeamMarkdown content={item.content ?? ''} />
      </div>
    );
  })();
  const tip = [t('eventIndex', { n: index }), start != null && new Date(start).toLocaleTimeString(i18n.language)].filter(Boolean).join(' · ');
  return (
    <li className="flex items-start gap-2 py-0.5" data-seq={item.seq} data-type={item.kind}>
      {/* 类型徽标（照 Multica task-transcript）；第几个事件、时间放悬停提示 */}
      <span
        className={cn('mt-[3px] w-10 shrink-0 rounded px-1 py-px text-center text-[11px] font-medium leading-4', KIND_BADGE[item.kind])}
        title={tip}
      >
        {t(`kind.${item.kind}`)}
      </span>
      <div className="min-w-0 flex-1">{body}</div>
    </li>
  );
}

export function RunTranscriptDialog({
  run,
  onClose,
  onChanged,
}: {
  run: TeamRun | null;
  onClose: () => void;
  /** 在弹窗里点「重试」后通知调用方重取运行 */
  onChanged?: () => void;
}) {
  const { t, i18n } = useTranslation('teamRuns');
  const { t: tc } = useTranslation();
  const failure = useFailure();
  const [detail, setDetail] = useState<TeamRun | null>(null);
  const [messages, setMessages] = useState<TeamRunMessage[]>([]);
  const [newestFirst, setNewestFirst] = useState(false);
  const [filter, setFilter] = useState<Filter>('all');
  const { error: retryError, call } = useRunAction(() => onChanged?.());
  const listRef = useRef<HTMLUListElement>(null);
  const runId = run?.id;
  /** 每次打开换一个前缀：思考块、工具行的展开状态不跨打开保留，一律从折叠开始 */
  const blockKey = useMemo(() => `team-run:${runId}:${Date.now()}`, [runId]);

  const loadDetail = useCallback(() => {
    if (!runId) return;
    teamApi.get<TeamRun>(`/team/v1/runs/${runId}`).then(setDetail).catch(() => {});
  }, [runId]);

  useEffect(() => {
    setDetail(null);
    setMessages([]);
    setFilter('all');
    if (!runId) return;
    loadDetail();
    teamApi
      .get<TeamRunMessage[]>(`/team/v1/runs/${runId}/messages?after=0`)
      .then((list) => setMessages(Array.isArray(list) ? list : []))
      .catch(() => {});
  }, [runId, loadDetail]);

  useTeamEvents((e) => {
    if (!runId) return;
    const p = (e.payload ?? {}) as Record<string, unknown>;
    if (e.type === 'run:message' && p.run_id === runId) {
      const m = p as unknown as TeamRunMessage;
      setMessages((list) => (list.some((x) => x.seq === m.seq) ? list : [...list, m].sort((a, b) => a.seq - b.seq)));
    } else if (e.type.startsWith('run:') && p.id === runId) {
      loadDetail();
    }
  });

  const view = detail ?? run;
  const items = useMemo(() => buildTranscript(messages, view, t), [messages, view, t]);
  const shown = useMemo(() => {
    const list = items.filter((i) => filter === 'all' || (filter === 'tools' ? i.kind === 'tool' : i.kind === 'error'));
    return newestFirst ? [...list].reverse() : list;
  }, [items, filter, newestFirst]);
  if (!view) return <Dialog.Root open={false} />;

  const active = isActiveRun(view);
  const failed = view.status === 'failed' ? failure(view.failure_reason) : null;
  const startMs = time(view.started_at ?? view.created_at);
  const endMs = time(view.completed_at ?? undefined) ?? (active ? Date.now() : null);
  const meta = [
    startMs != null && t('meta.started', { time: new Date(startMs).toLocaleString(i18n.language, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) }),
    startMs != null && endMs != null && t('meta.took', { duration: formatSessionDuration(Math.max(0, endMs - startMs), tc) }),
    t('meta.events', { count: items.length }),
  ].filter(Boolean);
  // 时间轴：每个事件一段，宽度按它到下一个事件的时长（最短也给一点，太长的压一压）
  const spans = items.map((item, i) => {
    const a = time(item.at);
    const b = time(items[i + 1]?.at) ?? endMs;
    return Math.min(Math.max(a != null && b != null ? b - a : 1000, 1000), 120_000);
  });
  const copyAll = () =>
    void navigator.clipboard
      ?.writeText(items.map((it, i) => `#${i + 1} [${t(`kind.${it.kind}`)}]\n${itemText(it)}`).join('\n\n'))
      .then(() => toast.success(t('copied')))
      .catch(() => {});
  const seek = (seq: number) => {
    setFilter('all');
    requestAnimationFrame(() => listRef.current?.querySelector(`[data-seq="${seq}"]`)?.scrollIntoView({ block: 'center' }));
  };
  const statusTone =
    view.status === 'failed'
      ? 'bg-[var(--error-bg)] text-[var(--error-fg)]'
      : view.status === 'completed'
        ? 'bg-[var(--surface-chip)] text-[var(--diff-add-fg)]'
        : 'bg-[var(--surface-chip)] text-[var(--text-secondary)]';
  const toolButton = 'flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]';

  return (
    <Dialog.Root open={Boolean(run)} onOpenChange={(open) => !open && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          // 高度跟着内容（事件少、没有事件时不留大片空白），最多 80vh
          className="modal-panel fixed inset-0 z-[10000] m-auto flex h-fit max-h-[80vh] w-[860px] max-w-[calc(100vw-32px)] flex-col gap-2 p-4"
          style={WINDOW_NO_DRAG_STYLE}
          aria-describedby={undefined}
        >
          <div className="flex min-w-0 items-center gap-2">
            <span className={cn('shrink-0 rounded-full px-2 py-0.5 text-xs font-medium', statusTone)} data-status={view.status}>
              {t(`status.${view.status}`, { defaultValue: view.status })}
            </span>
            <ActorAvatar name={view.employee_name} type="employee" id={view.employee_id} working={view.status === 'running'} className="h-5 w-5" />
            <Dialog.Title aria-label={t('transcriptTitle', { name: view.employee_name })} className="min-w-0 truncate text-sm font-medium">
              {view.employee_name}
              {view.trigger_source && (
                <span className="font-normal text-[var(--text-secondary)]">
                  {' · '}
                  {t(`trigger.${view.trigger_source}`, { defaultValue: view.trigger_source })}
                </span>
              )}
            </Dialog.Title>
            <span className="flex-1" />
            <Dialog.Close aria-label={t('close')} className="rounded-md p-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]">
              <X className="h-4 w-4" />
            </Dialog.Close>
          </div>
          <div className="flex flex-wrap items-center gap-1 text-xs text-[var(--text-secondary)]">
            <span className="mr-auto">{meta.join(' · ')}</span>
            {items.length > 0 && (
              <>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button type="button" className={cn(toolButton, filter !== 'all' && 'text-[var(--text-primary)]')}>
                  <ListFilter className="h-3.5 w-3.5" />
                  {filter === 'all' ? t('filter.label') : t(`filter.${filter}`)}
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="z-[10001]">
                {(['all', 'tools', 'errors'] as const).map((f) => (
                  <DropdownMenuItem key={f} onSelect={() => setFilter(f)}>
                    {t(`filter.${f}`)}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
            <button type="button" aria-pressed={newestFirst} className={toolButton} onClick={() => setNewestFirst((v) => !v)}>
              <ArrowDownUp className="h-3.5 w-3.5" />
              {newestFirst ? t('newestFirst') : t('oldestFirst')}
            </button>
            <button type="button" className={toolButton} onClick={copyAll}>
              <Copy className="h-3.5 w-3.5" />
              {t('copyAll')}
            </button>
              </>
            )}
          </div>
          {items.length > 0 && (
            <div className="flex h-2 w-full gap-px overflow-hidden rounded-full" role="group" aria-label={t('timeline')}>
              {items.map((item, i) => (
                <button
                  key={item.seq}
                  type="button"
                  aria-label={`${t('eventIndex', { n: i + 1 })} ${t(`kind.${item.kind}`)}`}
                  title={`${t('eventIndex', { n: i + 1 })} ${t(`kind.${item.kind}`)}`}
                  className={cn('h-full min-w-[3px] basis-0 hover:opacity-100', KIND_TONE[item.kind])}
                  style={{ flexGrow: spans[i] }}
                  onClick={() => seek(item.seq)}
                />
              ))}
            </div>
          )}
          {failed && (
            // 和 Solo 的错误卡片同一个组件：原因人话（原因码在悬停提示里）、处理建议、重试、报错原文
            <ErrorNotice
              role="alert"
              data-failure={failed.code}
              message={<span title={failed.code}>{failed.label}</span>}
              description={failed.hint || undefined}
              actions={
                <Button
                  size="sm"
                  compact
                  tone="quiet"
                  onClick={async () => {
                    if (await call(`/team/v1/runs/${view.id}/retry`)) onClose();
                  }}
                >
                  <RotateCcw size={12} />
                  {t('retry')}
                </Button>
              }
            >
              {view.error && (
                <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-[var(--surface-chip)] p-2 font-mono text-[11px] text-[var(--text-secondary)]">
                  {view.error}
                </pre>
              )}
              {retryError && <div className="mt-1 text-xs text-[var(--error-fg)]">{retryError}</div>}
            </ErrorNotice>
          )}
          <ul ref={listRef} className="flex min-h-0 flex-1 flex-col gap-1 overflow-auto empty:hidden" aria-label={t('transcript')}>
            {shown.map((item) => {
              const i = items.indexOf(item);
              return (
                <TranscriptRow
                  key={item.seq}
                  item={item}
                  index={i + 1}
                  blockKey={blockKey}
                  active={active}
                  nextAt={items[i + 1]?.at ?? view.completed_at ?? undefined}
                />
              );
            })}
            {items.length === 0 && !failed && (
              <li className="py-4 text-xs text-[var(--text-secondary)]">{active ? t('waiting') : t('noMessages')}</li>
            )}
            {items.length > 0 && shown.length === 0 && <li className="py-4 text-xs text-[var(--text-secondary)]">{t('filter.empty')}</li>}
          </ul>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
