/**
 * 多选后的批量操作条（照 Multica batch-action-toolbar）：改状态 / 优先级 / 负责人、删除（二次确认）。
 * 走 `POST /issues/batch`、`/issues/batch-delete`，服务端只回改成的条数；少于选中数就显示「已更新 n/m 条」。
 * 结果用 Solo 同一套提示条（lib/toast，和「已创建 UX-n · 查看」同一个位置和样子）；Esc 清除选择由 IssuesView 处理。
 * 派给数字员工 / 小队时照常问「确认指派 / 暂不开始」，选暂不开始整批带 suppress_run。
 * 选中的任务在状态 / 优先级 / 负责人上取值一致时，对应下拉里把这个值预先打勾（照 Multica commonIssueFields）；
 * 不一致、或有选中的任务不在 `issues` 里（别处加载的）就不打勾。
 */
import { MoreHorizontal, Trash2, X } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { decodeTeamError, teamApi } from '../api';
import { removeDeletedIssuesFromInbox } from '../inbox/useInboxList';
import { TOAST_READ_MS, usePresence } from '../components/motion';
import { isAgentAssignee, useIssueCatalog } from '../issues/catalog';
import { canDeleteIssue } from '../issues/deletePermission';
import { AssigneePicker, DateChip, LabelPicker, PriorityPicker, ProjectPicker, PropertyEditor, StatusPicker } from '../issues/pickers';
import { IssuePickDialog } from '../issues/detail/DuplicatesSection';
import { useRunConfirm } from '../issues/runConfirm';
import type { ActorType, IssuePriority, TeamIssue } from '../issues/types';

const BTN =
  'flex h-7 items-center gap-1 rounded-md px-2 text-xs hover:bg-[var(--surface-hover)] disabled:opacity-50';

export interface CommonIssueFields {
  status: string | null;
  priority: IssuePriority | null;
  /** `none` = 全都没人负责；null = 不一致 */
  assignee: { type: ActorType; id: string } | 'none' | null;
  projectId: string | null;
}

/** 选中的任务里取值都一样的字段（照 Multica commonIssueFields）；有选中项不在 issues 里就当作不一致 */
export function commonIssueFields(selected: string[], issues: TeamIssue[]): CommonIssueFields {
  const byId = new Map(issues.map((i) => [i.id, i]));
  const rows = selected.map((id) => byId.get(id));
  const out: CommonIssueFields = { status: null, priority: null, assignee: null, projectId: null };
  if (!rows.length || rows.some((r) => !r)) return out;
  const all = rows as TeamIssue[];
  const same = <T,>(pick: (i: TeamIssue) => T): T | null => (all.every((i) => pick(i) === pick(all[0])) ? pick(all[0]) : null);
  const who = (i: TeamIssue) => (i.assignee_type && i.assignee_id ? `${i.assignee_type}:${i.assignee_id}` : '');
  const a = same(who);
  return {
    status: same((i) => i.status),
    priority: same((i) => i.priority),
    assignee: a === null ? null : a === '' ? 'none' : { type: all[0].assignee_type as ActorType, id: all[0].assignee_id as string },
    projectId: same((i) => i.project_id ?? ''),
  };
}

/** 没有一致值时传给下拉的占位：不等于任何选项，所以一项都不打勾 */
const NO_PICK = '__mixed__';

export function BatchToolbar({
  spaceId,
  selected,
  issues,
  placement = 'floating',
  clearSelectionOnApply = false,
  onClear,
  onDone,
  onLocal,
  className,
}: {
  spaceId: string;
  selected: string[];
  /** 选中项所在的任务列表，用来算「共同的」状态 / 优先级 / 负责人；不给就都不预选 */
  issues?: TeamIssue[];
  /** floating：浮在页面底部（列表 / 看板）；inline：嵌在所属区块里（子任务头部） */
  placement?: 'floating' | 'inline';
  /** 状态 / 优先级 / 负责人整批都改成了就清掉选中（子任务区用：批量是一次性的，留着选中像没做完）；部分失败或失败则保留，方便重试（照上游 #9449） */
  clearSelectionOnApply?: boolean;
  onClear: () => void;
  /** 写完（成功、部分成功或失败）后：重取列表，失败时借此退回先显示的新值 */
  onDone: () => void;
  /** 确认后、发请求前：先把新值显示在选中的任务上（照 Multica 批量改立刻变），不给就等服务端返回 */
  onLocal?: (ids: string[], patch: Partial<TeamIssue>) => void;
  /** 页面底部有提示栏时往上让（IssuesView 给 bottom-11），不压住「取消隐藏」 */
  className?: string;
}) {
  const { t } = useTranslation('teamIssueViews');
  const { t: ti } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const ask = useRunConfirm();
  const dialog = useOptionalConfirmDialog();
  const [busy, setBusy] = useState(false);
  const [pickingParent, setPickingParent] = useState(false);
  const [validateOnly, setValidateOnly] = useState(false);
  const [failures, setFailures] = useState<{ issue_id: string; message?: string }[]>([]);
  // 取消选择后条先播完退场动画再卸，退场期间「已选 N 条」停在最后一次的数（照 Multica AnimatePresence）
  const presence = usePresence(selected.length || null);
  if (!presence.value) return null;
  const count = presence.value;
  const common = commonIssueFields(selected, issues ?? []);

  const update = async (fields: Record<string, unknown>) => {
    if (busy) return;
    let suppress = false;
    if (!validateOnly && isAgentAssignee(fields.assignee_type as string) && fields.assignee_id) {
      const choice = await ask(
        catalog.actorName(fields.assignee_type as string, fields.assignee_id as string),
        'assign',
        count,
      );
      if (!choice) return;
      suppress = choice === 'suppress';
    }
    const local = { ...fields } as Partial<TeamIssue>;
    if (typeof fields.status === 'string') {
      const st = catalog.status(fields.status);
      if (st) Object.assign(local, { status_category: st.category, status_name: st.name });
    }
    if (!validateOnly && !('properties' in fields) && !('add_label_ids' in fields) && !('remove_label_ids' in fields)) onLocal?.(selected, local);
    try {
      const { updated, results = [] } = await teamApi.post<{
        updated: number; results: { issue_id: string; updated: boolean; message?: string }[];
      }>(
        `/team/v1/spaces/${spaceId}/issues/batch`,
        { issue_ids: selected, fields, ...(suppress ? { suppress_run: true } : {}), ...(validateOnly ? { validate_only: true } : {}) },
      );
      setFailures(results.filter((result) => !result.updated));
      if (validateOnly) {
        toast.info(t('batch.checked', { updated, count }));
        return;
      }
      if (updated < count) toast.warning(t('batch.partial', { updated, count }));
      else {
        if (clearSelectionOnApply) onClear();
        toast.success(t('batch.updated', { count }), { duration: TOAST_READ_MS });
      }
      onDone();
    } catch (e) {
      toast.error(decodeTeamError(e).message);
      onDone();
    }
  };

  // 选中的每一条（已加载的）都得能删；服务端整批验，有一条不行就整批 403
  const canDeleteSelection = selected
    .map((id) => (issues ?? []).find((i) => i.id === id))
    .every((row) => !row || canDeleteIssue(row, catalog.me, catalog.employees));
  const remove = async () => {
    if (!canDeleteSelection) return;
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
      void removeDeletedIssuesFromInbox(spaceId, selected);
      toast.success(t('batch.deleted', { count: deleted }), { duration: TOAST_READ_MS });
      onClear();
      onDone();
    } catch (e) {
      toast.error(decodeTeamError(e).message);
    } finally {
      setBusy(false);
    }
  };

  const bar = (
    <div
      role="toolbar"
      aria-label={t('batch.label')}
      ref={presence.ref}
      data-state={presence.state}
      onAnimationEnd={presence.onAnimationEnd}
      className={cn(
        'team-rise flex items-center gap-1 whitespace-nowrap',
        placement === 'floating'
          ? 'rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 py-1 shadow-lg'
          : cn('flex-wrap', className),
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
        value={common.status ?? ''}
        projectId={common.projectId || undefined}
        onChange={(status) => void update({ status })}
        trigger={
          <button type="button" className={BTN} disabled={busy}>
            {t('batch.status')}
          </button>
        }
      />
      <PriorityPicker
        value={common.priority ?? (NO_PICK as IssuePriority)}
        onChange={(priority) => void update({ priority })}
        trigger={
          <button type="button" className={BTN} disabled={busy}>
            {t('batch.priority')}
          </button>
        }
      />
      <AssigneePicker
        type={common.assignee === 'none' ? null : common.assignee ? common.assignee.type : 'member'}
        id={common.assignee === 'none' ? null : common.assignee ? common.assignee.id : NO_PICK}
        onChange={(type, id) => void update({ assignee_type: type, assignee_id: id })}
        trigger={
          <button type="button" className={BTN} disabled={busy}>
            {t('batch.assignee')}
          </button>
        }
      />
      <Popover>
        <PopoverTrigger asChild>
          <button type="button" className={BTN} disabled={busy} aria-label={ti('detail.more')}>
            <MoreHorizontal size={15} />
          </button>
        </PopoverTrigger>
        <PopoverContent align="center" className="max-h-[60vh] w-72 max-w-[calc(100vw-24px)] space-y-2 overflow-y-auto">
          <ProjectPicker value={common.projectId} onChange={(project_id) => void update({ project_id })} />
          <div className="flex flex-wrap gap-1">
            <LabelPicker value={[]} onChange={(add_label_ids) => void update({ add_label_ids })}
              trigger={<button className={BTN} type="button">{t('batch.addLabels')}</button>} />
            <LabelPicker value={[]} onChange={(remove_label_ids) => void update({ remove_label_ids })}
              trigger={<button className={BTN} type="button">{t('batch.removeLabels')}</button>} />
          </div>
          <label className="flex items-center gap-2 text-xs">
            <input type="checkbox" checked={validateOnly} onChange={(e) => setValidateOnly(e.currentTarget.checked)} />
            {t('batch.validateOnly')}
          </label>
          <div className="flex flex-wrap gap-2">
            <DateChip value={null} label={ti('field.startDate')} start onChange={(start_date) => void update({ start_date })} />
            <DateChip value={null} label={ti('field.dueDate')} onChange={(due_date) => void update({ due_date })} />
          </div>
          <div className="flex items-center gap-2">
            <button type="button" className={BTN} onClick={() => setPickingParent(true)}>{ti('field.parent')}</button>
            <button type="button" className={BTN} onClick={() => void update({ parent_id: null })}>{ti('field.notSet')}</button>
          </div>
          {catalog.properties.filter((property) => !property.archived_at).map((property) => (
            <div key={property.id} className="grid grid-cols-2 items-center gap-2">
              <span className="truncate text-xs" title={property.name}>{property.name}</span>
              <PropertyEditor property={property} value={null}
                onChange={(value) => void update({ properties: { [property.id]: value ?? null } })} />
            </div>
          ))}
        </PopoverContent>
      </Popover>
      <IssuePickDialog spaceId={spaceId} open={pickingParent} onOpenChange={setPickingParent}
        excludeIds={selected} title={ti('field.parent')} onPick={(issue) => void update({ parent_id: issue.id })} />
      {failures.length > 0 && (
        <Popover>
          <PopoverTrigger asChild>
            <button type="button" className={BTN} aria-label={t('batch.partial', { updated: count - failures.length, count })}>
              {t('batch.partial', { updated: count - failures.length, count })}
            </button>
          </PopoverTrigger>
          <PopoverContent className="max-h-[50vh] w-80 overflow-y-auto whitespace-normal">
            <ul className="space-y-2 text-xs">
              {failures.map((row) => (
                <li key={row.issue_id}>
                  <strong>{issues?.find((issue) => issue.id === row.issue_id)?.identifier ?? row.issue_id}</strong>
                  {row.message && <p className="break-words">{row.message}</p>}
                </li>
              ))}
            </ul>
          </PopoverContent>
        </Popover>
      )}
      <span className="mx-1 h-4 w-px bg-[var(--border-default)]" />
      <button
        type="button"
        className={`${BTN} text-[var(--error-fg)]`}
        disabled={busy || !canDeleteSelection}
        title={canDeleteSelection ? undefined : t('batch.deleteRestricted')}
        onClick={() => void remove()}
      >
        <Trash2 className="h-3.5 w-3.5" />
        {t('batch.delete')}
      </button>
    </div>
  );
  // 浮动条的居中位移放在外层：动画的 transform 会盖掉元素自己的 translate
  return placement === 'floating' ? <div className={cn('absolute bottom-4 left-1/2 z-[5] -translate-x-1/2 max-[899px]:bottom-[calc(1rem+var(--chat-launcher-clearance,0px))]', className)}>{bar}</div> : bar;
}
