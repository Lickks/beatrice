/**
 * 运行消息的实时合并（任务页运行块、执行记录弹窗、对话窗的实时步骤共用）：
 * 服务端每批推一个 `run:messages` 事件 `{run_id, issue_id, chat_id, messages: [...按 seq 升序]}`，
 * 单条 content / output 太长会被截断、input 太大会被丢掉，这条带 `truncated: true`；全文用 `GET /team/v1/runs/{id}/messages?after=<seq>` 补拉。
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { teamApi } from '../../api';
import { useTeamEvents, type TeamEvent } from '../../events';
import type { TeamRunMessage } from '../types';

export const RUN_MESSAGES_EVENT = 'run:messages';

/** 截断的消息攒一会儿再补拉，一批连着来的只拉一次 */
const BACKFILL_DELAY_MS = 300;

/** 第一个 seq >= target 的位置 */
function lowerBound(list: readonly TeamRunMessage[], seq: number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].seq < seq) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * 把一批消息按 seq 合进有序列表：按 seq 去重，新消息通常在尾部直接 append，乱序的才二分插入。
 * 同 seq 已有的是截断版、来的是全文版时，换成全文；其余重复丢弃。没有变化时原样返回传入的列表。
 */
export function mergeRunMessages(list: TeamRunMessage[], incoming: readonly TeamRunMessage[]): TeamRunMessage[] {
  let out = list;
  let copied = false;
  const own = () => {
    if (!copied) {
      out = list.slice();
      copied = true;
    }
    return out;
  };
  for (const m of incoming) {
    const last = out[out.length - 1];
    if (!last || m.seq > last.seq) {
      own().push(m);
      continue;
    }
    const at = lowerBound(out, m.seq);
    if (out[at]?.seq === m.seq) {
      if (out[at].truncated && !m.truncated) own()[at] = m;
    } else own().splice(at, 0, m);
  }
  return out;
}

/** 这批里被截断的最小 seq；没有返回 null */
export function minTruncatedSeq(messages: readonly TeamRunMessage[]): number | null {
  let min: number | null = null;
  for (const m of messages) if (m.truncated && (min === null || m.seq < min)) min = m.seq;
  return min;
}

export type RunMessagesLoad = 'idle' | 'loading' | 'done' | 'error';

interface State {
  runId: string | null;
  messages: TeamRunMessage[];
  load: RunMessagesLoad;
}
const NONE: TeamRunMessage[] = [];

/**
 * 一次运行的消息：`enabled` 时拉一次全量（`after=0`），之后靠 `run:messages` 增量合并；
 * 事件里被截断的条目防抖后补拉全文替换。换 runId 就是一份全新的（旧的不会闪一下）。
 * `onEvent` 收其余所有事件，调用方不用再订阅一遍。
 */
export function useRunMessages(runId: string | null | undefined, enabled = true, onEvent?: (e: TeamEvent) => void) {
  const id = runId ?? null;
  const [state, setState] = useState<State>({ runId: null, messages: NONE, load: 'idle' });
  const messages = state.runId === id ? state.messages : NONE;
  const load: RunMessagesLoad = state.runId === id ? state.load : 'idle';
  /** 异步结果只写回还在看的那个运行；事件到得比拉取早时，先给它开一份空的 */
  const patch = useCallback((target: string, fn: (s: State) => State, create: boolean) => {
    setState((s) => (s.runId === target ? fn(s) : create ? fn({ runId: target, messages: NONE, load: 'idle' }) : s));
  }, []);

  const fetchAfter = useCallback(
    (target: string, after: number, initial: boolean) => {
      if (initial) patch(target, (s) => ({ ...s, load: 'loading' }), true);
      teamApi
        .get<TeamRunMessage[]>(`/team/v1/runs/${target}/messages?after=${after}`)
        .then((list) =>
          patch(target, (s) => ({ ...s, messages: mergeRunMessages(s.messages, Array.isArray(list) ? list : []), load: initial ? 'done' : s.load }), false),
        )
        .catch(() => initial && patch(target, (s) => ({ ...s, load: 'error' }), false));
    },
    [patch],
  );

  const reload = useCallback(() => {
    if (id) fetchAfter(id, 0, true);
  }, [id, fetchAfter]);

  useEffect(() => {
    if (id && enabled && load === 'idle') fetchAfter(id, 0, true);
  }, [id, enabled, load, fetchAfter]);

  const backfill = useRef<{ seq: number | null; timer?: ReturnType<typeof setTimeout> }>({ seq: null });
  useEffect(
    () => () => {
      clearTimeout(backfill.current.timer);
      backfill.current = { seq: null };
    },
    [id],
  );

  useTeamEvents((e) => {
    if (e.type !== RUN_MESSAGES_EVENT) return onEvent?.(e);
    if (!id) return;
    const p = (e.payload ?? {}) as { run_id?: string; messages?: TeamRunMessage[] };
    if (p.run_id !== id || !Array.isArray(p.messages) || !p.messages.length) return;
    const batch = p.messages;
    patch(id, (s) => ({ ...s, messages: mergeRunMessages(s.messages, batch) }), true);
    const cut = minTruncatedSeq(batch);
    if (cut === null) return;
    const b = backfill.current;
    b.seq = b.seq === null ? cut : Math.min(b.seq, cut);
    clearTimeout(b.timer);
    b.timer = setTimeout(() => {
      const from = b.seq;
      b.seq = null;
      if (from !== null) fetchAfter(id, from - 1, false);
    }, BACKFILL_DELAY_MS);
  });

  return { messages, load, reload };
}
