/**
 * 多选后的批量操作条（照 Multica batch-action-toolbar）：改状态 / 优先级 / 负责人、删除（二次确认）。
 * 走 `POST /issues/batch`、`/issues/batch-delete`，服务端只回改成的条数；少于选中数就显示「已更新 n/m 条」。
 * 结果提示浮在操作条上方、3 秒后消失，不撑宽操作条；Esc 清除选择由 IssuesView 处理。
 * 派给数字员工 / 小队时照常问「开始 / 暂不开始」，选暂不开始整批带 suppress_run。
 */
import { Check, Trash2, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { cn } from '@/lib/utils';

import { decodeTeamError, teamApi } from '../api';
import { isAgentAssignee, useIssueCatalog } from '../issues/catalog';
import { AssigneePicker, PriorityPicker, StatusPicker } from '../issues/pickers';
import { useRunConfirm } from '../issues/runConfirm';

const BTN =
  'flex h-7 items-center gap-1 rounded-md px-2 text-xs hover:bg-[var(--surface-hover)] disabled:opacity-50';

export function BatchToolbar({
  spaceId,
  selected,
  onClear,
  onDone,
}: {
  spaceId: string;
  selected: string[];
  onClear: () => void;
  /** 写完（成功或部分成功）后：重取列表 */
  onDone: () => void;
}) {
  const { t } = useTranslation('teamIssueViews');
  const catalog = useIssueCatalog();
  const ask = useRunConfirm();
  const dialog = useOptionalConfirmDialog();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; ok: boolean } | null>(null);
  useEffect(() => {
    if (!message) return;
    const h = setTimeout(() => setMessage(null), 3000);
    return () => clearTimeout(h);
  }, [message]);
  if (!selected.length) return null;
  const count = selected.length;

  const update = async (fields: Record<string, unknown>) => {
    let suppress = false;
    if (isAgentAssignee(fields.assignee_type as string) && fields.assignee_id) {
      const choice = await ask(
        catalog.actorName(fields.assignee_type as string, fields.assignee_id as string),
        'assign',
        count,
      );
      if (!choice) return;
      suppress = choice === 'suppress';
    }
    setBusy(true);
    try {
      const { updated } = await teamApi.post<{ updated: number }>(
        `/team/v1/spaces/${spaceId}/issues/batch`,
        { issue_ids: selected, fields, ...(suppress ? { suppress_run: true } : {}) },
      );
      setMessage({
        text: updated < count ? t('batch.partial', { updated, count }) : t('batch.updated', { count }),
        ok: updated === count,
      });
      onDone();
    } catch (e) {
      setMessage({ text: decodeTeamError(e).message, ok: false });
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    const ok = dialog
      ? await dialog.confirm({
          title: t('batch.deleteTitle', { count }),
          description: t('batch.deleteDescription', { count }),
          confirmText: t('batch.delete'),
          cancelText: t('cancel'),
          confirmVariant: 'destructive',
        })
      : true;
    if (!ok) return;
    setBusy(true);
    try {
      const { deleted } = await teamApi.post<{ deleted: number }>(
        `/team/v1/spaces/${spaceId}/issues/batch-delete`,
        { issue_ids: selected },
      );
      setMessage({ text: t('batch.deleted', { count: deleted }), ok: true });
      onClear();
      onDone();
    } catch (e) {
      setMessage({ text: decodeTeamError(e).message, ok: false });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      role="toolbar"
      aria-label={t('batch.label')}
      className="absolute bottom-4 left-1/2 z-[5] flex -translate-x-1/2 items-center gap-1 whitespace-nowrap rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 py-1 shadow-lg"
    >
      <span className="px-1 text-xs font-medium">
        {t('batch.selected', { count })}
      </span>
      <button type="button" aria-label={t('batch.clear')} className={BTN} onClick={onClear}>
        <X className="h-3.5 w-3.5" />
      </button>
      <span className="mx-1 h-4 w-px bg-[var(--border-default)]" />
      <StatusPicker
        value=""
        onChange={(status) => void update({ status })}
        trigger={
          <button type="button" className={BTN} disabled={busy}>
            {t('batch.status')}
          </button>
        }
      />
      <PriorityPicker
        value="none"
        onChange={(priority) => void update({ priority })}
        trigger={
          <button type="button" className={BTN} disabled={busy}>
            {t('batch.priority')}
          </button>
        }
      />
      <AssigneePicker
        type={null}
        id={null}
        onChange={(type, id) => void update({ assignee_type: type, assignee_id: id })}
        trigger={
          <button type="button" className={BTN} disabled={busy}>
            {t('batch.assignee')}
          </button>
        }
      />
      <span className="mx-1 h-4 w-px bg-[var(--border-default)]" />
      <button
        type="button"
        className={`${BTN} text-[var(--error-fg)]`}
        disabled={busy}
        onClick={() => void remove()}
      >
        <Trash2 className="h-3.5 w-3.5" />
        {t('batch.delete')}
      </button>
      {message && (
        <span
          role="status"
          className={cn(
            'absolute bottom-full left-1/2 mb-3 flex -translate-x-1/2 items-center gap-1.5 rounded-full px-3 py-1.5 text-13 font-medium shadow-lg',
            message.ok
              ? 'bg-[var(--accent-cta-bg-pure)] text-[var(--accent-pure-cta-fg)]'
              : 'bg-[hsl(var(--destructive))] text-[var(--accent-pure-cta-fg)]',
          )}
        >
          {message.ok && <Check className="h-3.5 w-3.5" aria-hidden />}
          {message.text}
        </span>
      )}
    </div>
  );
}
