/**
 * 状态库（照 Multica issue-statuses-tab，嵌在设置·工作流下方）：按分类列出状态，内置状态只读；
 * owner/admin 新建（名称 / 分类 / 颜色 / 描述）、改名改色、归档（有任务在用或命名工作流列着时被拒，原因照服务端）。
 */
import { Archive, MoreHorizontal, Pencil, Plus } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { FormField } from '@/components/ui/form-field';
import { Input, Textarea } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { SETTINGS_CARD_CLASS, SETTINGS_SECTION_TITLE_CLASS } from '@/components/settings/settingsRowClasses';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { teamApi } from '../api';
import { CATEGORIES, type StatusCategory, type TeamStatus, type Workflow } from './model';
import { useContextMenu } from '../components/contextMenu';
import { useStatusLabel } from '../issues/pickers';
import { Modal, StatusDot, errorText } from './parts';

const DEFAULT_COLORS: Record<StatusCategory, string> = {
  unstarted: '#94a3b8',
  started: '#3b82f6',
  done: '#22c55e',
  closed: '#64748b',
};

type Draft = { id?: string; name: string; category: StatusCategory; color: string; description: string };

function StatusDialog({
  spaceId,
  draft,
  onClose,
}: {
  spaceId: string;
  draft: Draft;
  onClose: () => void;
}) {
  const { t } = useTranslation('teamWorkflows');
  const [current, setForm] = useState<Draft>(draft);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const editing = !!current.id;
  const set = (patch: Partial<Draft>) => setForm({ ...current, ...patch });

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const body = { name: current.name.trim(), color: current.color, description: current.description };
      if (editing) await teamApi.patch(`/team/v1/statuses/${encodeURIComponent(current.id!)}`, body);
      else {
        const created = await teamApi.post<TeamStatus>(`/team/v1/spaces/${encodeURIComponent(spaceId)}/statuses`, {
          ...body,
          category: current.category,
        });
        toast.success(t('statuses.created', { key: created.key }));
      }
      onClose();
    } catch (err) {
      setError(errorText(t, err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      onOpenChange={(open) => !open && onClose()}
      title={editing ? t('statuses.editTitle') : t('statuses.createTitle')}
    >
      <form className="flex flex-col gap-4" onSubmit={submit}>
        <FormField label={t('statuses.name')}>
          {(control) => (
            <Input {...control} autoFocus value={current.name} maxLength={64} placeholder={t('statuses.namePlaceholder')}
              onChange={(name) => set({ name })} />
          )}
        </FormField>
        <FormField label={t('statuses.category')} hint={editing ? t('statuses.categoryLocked') : undefined}>
          {() => (
            <SegmentedControl
              aria-label={t('statuses.category')}
              value={current.category}
              onValueChange={(category) =>
                !editing && set({ category, color: current.color === DEFAULT_COLORS[current.category]
                  ? DEFAULT_COLORS[category] : current.color })}
              options={CATEGORIES.map((c) => ({ value: c, label: t(`categories.${c}`), disabled: editing }))}
            />
          )}
        </FormField>
        <FormField label={t('statuses.color')}>
          {(control) => (
            <div className="flex items-center gap-2">
              <input type="color" aria-label={t('statuses.color')} value={current.color}
                onChange={(e) => set({ color: e.target.value })}
                className="h-8 w-10 shrink-0 cursor-pointer rounded border border-[var(--border-default)] bg-transparent" />
              <Input {...control} mono className="w-32" value={current.color} maxLength={7}
                onChange={(color) => set({ color })} />
            </div>
          )}
        </FormField>
        <FormField label={t('statuses.description')}>
          {(control) => (
            <Textarea {...control} rows={2} maxLength={256} value={current.description}
              placeholder={t('statuses.descriptionPlaceholder')} onChange={(description) => set({ description })} />
          )}
        </FormField>
        {error && <p className="text-13 text-[var(--error-fg)]" role="alert">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" variant="primary" loading={busy}
            disabled={busy || !current.name.trim() || !/^#[0-9a-fA-F]{6}$/.test(current.color)}>
            {t('common.save')}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

export function StatusLibrary({
  spaceId,
  statuses,
  workflows,
  canEdit,
}: {
  spaceId: string;
  statuses: TeamStatus[];
  workflows: Workflow[];
  canEdit: boolean;
}) {
  const { t } = useTranslation('teamWorkflows');
  const { confirm } = useConfirmDialog();
  // 内置状态显示中文名（同任务页），旁边等宽小字是系统 key
  const statusLabel = useStatusLabel();
  const [draft, setDraft] = useState<Draft | null>(null);
  // 行上右键弹「…」那份菜单，记住右键的是哪一行
  const ctx = useContextMenu();
  const [menuId, setMenuId] = useState<string | null>(null);
  const rowMenu = (s: TeamStatus) => (
    <>
      <DropdownMenuItem onSelect={() => setDraft({ ...s, description: s.description })}>
        <Pencil size={14} className="mr-2" />
        {t('statuses.edit')}
      </DropdownMenuItem>
      <DropdownMenuItem className="text-[var(--error-fg)]" onSelect={() => void archive(s)}>
        <Archive size={14} className="mr-2" />
        {t('statuses.archive')}
      </DropdownMenuItem>
    </>
  );
  const usage = (key: string) => workflows.filter((w) => !w.is_default && w.steps.some((s) => s.status_key === key)).length;

  const archive = async (s: TeamStatus) => {
    const okay = await confirm({
      title: t('statuses.archiveTitle', { name: s.name }),
      description: t('statuses.archiveDesc', { name: s.name }),
      confirmText: t('statuses.archive'),
      confirmVariant: 'destructive',
    });
    if (!okay) return;
    try {
      await teamApi.del(`/team/v1/statuses/${encodeURIComponent(s.id)}`);
      toast.success(t('statuses.archived'));
    } catch (err) {
      toast.error(errorText(t, err));
    }
  };

  return (
    <section id="status-library" className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <h3 className={cn(SETTINGS_SECTION_TITLE_CLASS, 'flex-1')}>{t('statuses.title')}</h3>
        {canEdit && (
          <Button size="sm" variant="cta"
            onClick={() => setDraft({ name: '', category: 'started', color: DEFAULT_COLORS.started, description: '' })}>
            <Plus size={14} className="mr-1" />
            {t('statuses.add')}
          </Button>
        )}
      </div>
      {CATEGORIES.map((category) => {
        const rows = statuses.filter((s) => s.category === category);
        if (!rows.length) return null;
        return (
          <div key={category} className={cn(SETTINGS_CARD_CLASS, 'overflow-hidden')}>
            <div className="border-b border-[var(--settings-theme-card-border)] px-3 py-2">
              <div className="text-13 font-medium">{t(`categories.${category}`)}</div>
              <div className="text-12 text-muted-foreground">{t(`categoryHints.${category}`)}</div>
            </div>
            <ul>
              {rows.map((s) => {
                const used = usage(s.key);
                return (
                  <li key={s.id} className="flex items-center gap-2.5 border-b border-[var(--settings-theme-card-border)] px-3 py-2 last:border-0" onContextMenu={canEdit && !s.is_system ? (e) => { setMenuId(s.id); ctx.onContextMenu(e); } : undefined}>
                    <StatusDot status={s} />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 text-13">
                        <span className="truncate">{statusLabel(s)}</span>
                        <code className="font-mono text-11 text-muted-foreground">{s.key}</code>
                        {s.is_system && (
                          <span className="rounded bg-[var(--surface-chip)] px-1.5 text-11 text-muted-foreground">
                            {t('statuses.builtin')}
                          </span>
                        )}
                      </div>
                      <div className="truncate text-12 text-muted-foreground">
                        {s.is_system ? t(`builtinDescriptions.${s.key}`, { defaultValue: s.description }) : s.description}
                        {!s.is_system && (
                          <span className="ml-1">
                            {used ? t('statuses.usedBy', { count: used }) : t('statuses.unused')}
                          </span>
                        )}
                      </div>
                    </div>
                    {canEdit && !s.is_system && (
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button size="xs" variant="secondary" tone="quiet" compact
                            aria-label={t('statuses.actions', { name: s.name })}>
                            <MoreHorizontal size={14} />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">{rowMenu(s)}</DropdownMenuContent>
                      </DropdownMenu>
                    )}
                    {menuId === s.id && ctx.menu(rowMenu(s))}
                  </li>
                );
              })}
            </ul>
          </div>
        );
      })}
      {canEdit && <p className="text-12 text-muted-foreground">{t('statuses.builtinLocked')}</p>}
      {draft && <StatusDialog key={draft.id ?? 'new'} spaceId={spaceId} draft={draft} onClose={() => setDraft(null)} />}
    </section>
  );
}
