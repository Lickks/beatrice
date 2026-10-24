/**
 * 多选后的批量操作条（照 Multica batch-action-toolbar，另加项目、标签增减、截止日期）：
 * 改状态 / 优先级 / 负责人 / 项目 / 加标签 / 去标签 / 截止日期 / 删除（二次确认）。
 * 走 `POST /issues/batch`、`/issues/batch-delete`，逐条结果里有失败的就显示「n 条没改成」。
 * 派给数字员工 / 小队时照常问「开始 / 暂不开始」，选暂不开始整批带 suppress_run。
 */
import { CalendarDays, FolderKanban, Tag, Trash2, X } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';

import { decodeTeamError, teamApi } from '../api';
import { isAgentAssignee, useIssueCatalog } from '../issues/catalog';
import {
  AssigneePicker,
  LabelDot,
  OptionsPicker,
  PriorityPicker,
  ProjectPicker,
  StatusPicker,
} from '../issues/pickers';
import { useRunConfirm } from '../issues/runConfirm';

interface BatchResult {
  results: { issue_id: string; ok: boolean; error?: string }[];
}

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
  const [message, setMessage] = useState<string | null>(null);
  const [due, setDue] = useState('');
  if (!selected.length) return null;

  const report = (res: BatchResult, okText: string) => {
    const failed = res.results.filter((r) => !r.ok);
    setMessage(
      failed.length
        ? t('batch.partial', { failed: failed.length, error: failed[0]?.error ?? '' })
        : okText,
    );
  };

  const update = async (fields: Record<string, unknown>) => {
    let suppress = false;
    if (isAgentAssignee(fields.assignee_type as string) && fields.assignee_id) {
      const choice = await ask(
        catalog.actorName(fields.assignee_type as string, fields.assignee_id as string),
      );
      if (!choice) return;
      suppress = choice === 'suppress';
    }
    setBusy(true);
    try {
      const res = await teamApi.post<BatchResult>(`/team/v1/spaces/${spaceId}/issues/batch`, {
        issue_ids: selected,
        fields,
        ...(suppress ? { suppress_run: true } : {}),
      });
      report(res, t('batch.updated', { count: selected.length }));
      onDone();
    } catch (e) {
      setMessage(decodeTeamError(e).message);
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    const ok = dialog
      ? await dialog.confirm({
          title: t('batch.deleteTitle', { count: selected.length }),
          description: t('batch.deleteDescription', { count: selected.length }),
          confirmText: t('batch.delete'),
          cancelText: t('cancel'),
          confirmVariant: 'destructive',
        })
      : true;
    if (!ok) return;
    setBusy(true);
    try {
      const res = await teamApi.post<BatchResult>(
        `/team/v1/spaces/${spaceId}/issues/batch-delete`,
        { issue_ids: selected },
      );
      report(res, t('batch.deleted', { count: selected.length }));
      onClear();
      onDone();
    } catch (e) {
      setMessage(decodeTeamError(e).message);
    } finally {
      setBusy(false);
    }
  };

  const labelOptions = catalog.labels.map((l) => ({
    value: l.id,
    label: l.name,
    icon: <LabelDot color={l.color} />,
  }));

  return (
    <div
      role="toolbar"
      aria-label={t('batch.label')}
      className="absolute bottom-4 left-1/2 z-[5] flex -translate-x-1/2 flex-wrap items-center gap-1 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 py-1 shadow-lg"
    >
      <span className="px-1 text-xs font-medium">
        {t('batch.selected', { count: selected.length })}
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
      <ProjectPicker
        value={null}
        onChange={(project_id) => void update({ project_id })}
        trigger={
          <button type="button" className={BTN} disabled={busy}>
            <FolderKanban className="h-3.5 w-3.5" />
            {t('batch.project')}
          </button>
        }
      />
      <OptionsPicker
        ariaLabel={t('batch.addLabel')}
        options={labelOptions}
        selected={[]}
        onSelect={(id) => void update({ add_label_ids: [id] })}
        trigger={
          <button type="button" className={BTN} disabled={busy}>
            <Tag className="h-3.5 w-3.5" />
            {t('batch.addLabel')}
          </button>
        }
      />
      <OptionsPicker
        ariaLabel={t('batch.removeLabel')}
        options={labelOptions}
        selected={[]}
        onSelect={(id) => void update({ remove_label_ids: [id] })}
        trigger={
          <button type="button" className={BTN} disabled={busy}>
            {t('batch.removeLabel')}
          </button>
        }
      />
      <Popover>
        <PopoverTrigger asChild>
          <button type="button" className={BTN} disabled={busy}>
            <CalendarDays className="h-3.5 w-3.5" />
            {t('batch.dueDate')}
          </button>
        </PopoverTrigger>
        <PopoverContent align="center" className="z-[10001] flex w-56 flex-col gap-2 p-3">
          <input
            type="date"
            aria-label={t('batch.dueDate')}
            className="h-7 rounded-md border border-[var(--border-default)] bg-transparent px-1.5 text-sm"
            value={due}
            onChange={(e) => setDue(e.target.value)}
          />
          <div className="flex justify-end gap-2">
            <button type="button" className={BTN} onClick={() => void update({ due_date: null })}>
              {t('batch.clearDue')}
            </button>
            <button
              type="button"
              className={BTN}
              disabled={!due}
              onClick={() => void update({ due_date: due })}
            >
              {t('batch.apply')}
            </button>
          </div>
        </PopoverContent>
      </Popover>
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
      {message && <span className="px-1 text-xs text-[var(--text-secondary)]">{message}</span>}
    </div>
  );
}
