/**
 * 运行消息（任务页运行块、执行记录弹窗、对话窗的实时步骤共用）：读 `query/runMessages.ts` 里 `["run-messages", runId]` 的缓存。
 * 实时的 `run:message`（每条一个事件）由 realtime 层攒 100ms 一并写进缓存，这里只订阅缓存，不自己听事件。
 */
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';

import { refreshTeamEventQueries, teamQueryClient } from '../../query/client';
import { runMessageKeys, runMessagesOptions } from '../../query/runMessages';
import type { TeamRunMessage } from '../types';

export type RunMessagesLoad = 'idle' | 'loading' | 'done' | 'error';

const NONE: TeamRunMessage[] = [];

/**
 * 一次运行的消息：`enabled` 时才建缓存条目并拉一次全量（`after=0`），之后靠实时事件增量并入。
 * 同一次运行结束时使缓存失效：展开时立即补拉，收起时等下次查看。
 */
export function useRunMessages(runId: string | null | undefined, enabled = true, live = false) {
  const id = runId ?? '';
  const query = useQuery({ ...runMessagesOptions(id), enabled: Boolean(id) && enabled }, teamQueryClient);
  const { refetch } = query;
  const liveRunId = useRef(live ? id : null);
  useEffect(() => {
    if (!live && id && liveRunId.current === id) {
      void refreshTeamEventQueries(teamQueryClient, { queryKey: runMessageKeys.run(id), exact: true });
    }
    liveRunId.current = live ? id : null;
  }, [live, id]);

  const messages = query.data ?? NONE;
  const load: RunMessagesLoad =
    query.status === 'success' ? 'done' : query.status === 'error' ? 'error' : query.fetchStatus === 'fetching' ? 'loading' : 'idle';
  return { messages, load, reload: () => void refetch() };
}
