/**
 * 目标详情页和收件箱共用的操作小件：带忙碌 / 报错 / 刷新的动作执行器、回复框、合并请求的批准 / 驳回、继续按钮。
 */
import { useCallback, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Input, Textarea } from '@/components/ui/input';

import { decodeTeamError } from '../api';
import { teamQueryClient } from '../query/client';
import { goalKeys } from '../query/pageQueries';
import { goalApi } from './goalApi';
import type { GoalMergeRequest } from './model';

/** 完成条件缺失的 422 给人话，其余原样 */
export function useGoalErrorText() {
  const { t } = useTranslation('teamGoals');
  return (e: unknown) => (decodeTeamError(e).code === 'team_goal_done_condition_required' ? t('error.doneRequired') : e instanceof Error ? e.message : String(e));
}

/** 执行一个动作：忙碌态、报错文案、成功后让目标详情 / 列表重取。run 返回是否成功。 */
export function useGoalRunner(spaceId: string) {
  const errorText = useGoalErrorText();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = useCallback(
    async (fn: () => Promise<unknown>) => {
      setBusy(true);
      try {
        await fn();
        setError('');
        await teamQueryClient.invalidateQueries({ queryKey: goalKeys.all(spaceId) });
        return true;
      } catch (e) {
        setError(errorText(e));
        return false;
      } finally {
        setBusy(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [spaceId],
  );
  return { busy, error, run };
}

/** 一个文本框 + 一个提交按钮；提交成功清空。 */
export function ReplyBox({
  placeholder,
  submitLabel,
  busy,
  onSubmit,
  rows = 2,
}: {
  placeholder: string;
  submitLabel: string;
  busy: boolean;
  onSubmit: (text: string) => Promise<boolean>;
  rows?: number;
}) {
  const [text, setText] = useState('');
  return (
    <div className="mt-2">
      <Textarea value={text} onChange={setText} rows={rows} aria-label={placeholder} placeholder={placeholder} />
      <div className="mt-1.5 flex justify-end">
        <Button variant="primary" size="xs" disabled={busy || !text.trim()} onClick={() => void onSubmit(text.trim()).then((ok) => ok && setText(''))}>
          {submitLabel}
        </Button>
      </div>
    </div>
  );
}

/** 继续（解除暂停）：可附一句话 */
export function ResumeControl({ goalId, busy, run }: { goalId: string; busy: boolean; run: (fn: () => Promise<unknown>) => Promise<boolean> }) {
  const { t } = useTranslation('teamGoals');
  const [note, setNote] = useState('');
  return (
    <span className="flex min-w-0 items-center gap-2">
      <Input value={note} onChange={setNote} size="sm" className="min-w-0 flex-1" ariaLabel={t('pause.resumeNote')} placeholder={t('pause.resumeNote')} />
      <Button variant="primary" size="xs" disabled={busy} onClick={() => void run(() => goalApi.resume(goalId, note.trim() || undefined)).then((ok) => ok && setNote(''))}>
        {t('pause.resume')}
      </Button>
    </span>
  );
}

/** 待批的合并请求：批准合并 / 驳回（填原因） */
export function MergeDecision({ mr, busy, run, extra }: { mr: Pick<GoalMergeRequest, 'id'>; busy: boolean; run: (fn: () => Promise<unknown>) => Promise<boolean>; extra?: ReactNode }) {
  const { t } = useTranslation('teamGoals');
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');
  return (
    <div className="mt-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="cta" size="xs" disabled={busy} onClick={() => void run(() => goalApi.approveMerge(mr.id))}>
          {t('merge.approve')}
        </Button>
        {!rejecting && (
          <Button variant="secondary" size="xs" disabled={busy} onClick={() => setRejecting(true)}>
            {t('merge.reject')}
          </Button>
        )}
        {extra}
      </div>
      {rejecting && (
        <div className="mt-2 flex items-center gap-2">
          <Input value={reason} onChange={setReason} size="sm" className="min-w-0 flex-1" ariaLabel={t('merge.rejectReason')} placeholder={t('merge.rejectReason')} />
          <Button
            variant="secondary"
            size="xs"
            disabled={busy || !reason.trim()}
            onClick={() => void run(() => goalApi.rejectMerge(mr.id, reason.trim())).then((ok) => ok && (setRejecting(false), setReason('')))}
          >
            {t('merge.confirmReject')}
          </Button>
        </div>
      )}
    </div>
  );
}
