/**
 * 多选后的批量操作条（照 Multica batch-action-toolbar）：改状态 / 优先级 / 负责人、删除（二次确认）。
 * 走 `POST /issues/batch`、`/issues/batch-delete`，服务端只回改成的条数；少于选中数就显示「已更新 n/m 条」。
 * 结果用 Solo 同一套提示条（lib/toast，和「已创建 UX-n · 查看」同一个位置和样子）；Esc 清除选择由 IssuesView 处理。
 * 派给数字员工 / 小队时照常问「确认指派 / 暂不开始」，选暂不开始整批带 suppress_run。
 */
import { Trash2, X } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { toast } from '@/lib/toast';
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
  className,
}: {
  spaceId: string;
  selected: string[];
  onClear: () => void;
  /** 写完（成功或部分成功）后：重取列表 */
  onDone: () => void;
  /** 页面底部有提示栏时往上让（IssuesView 给 bottom-11），不压住「取消隐藏」 */
  className?: string;
}) {
  const { t } = useTranslation('teamIssueViews');
  const catalog = useIssueCatalog();
  const ask = useRunConfirm();
  const dialog = useOptionalConfirmDialog();
  const [busy, setBusy] = useState(false);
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
      if (updated < count) toast.warning(t('batch.partial', { updated, count }));
      else toast.success(t('batch.updated', { count }), { duration: 3000 });
      onDone();
    } catch (e) {
      toast.error(decodeTeamError(e).message);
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
      toast.success(t('batch.deleted', { count: deleted }), { duration: 3000 });
      onClear();
      onDone();
    } catch (e) {
      toast.error(decodeTeamError(e).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      role="toolbar"
      aria-label={t('batch.label')}
      className={cn(
        'absolute bottom-4 left-1/2 z-[5] flex -translate-x-1/2 items-center gap-1 whitespace-nowrap rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 py-1 shadow-lg',
        className,
      )}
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
    </div>
  );
}
