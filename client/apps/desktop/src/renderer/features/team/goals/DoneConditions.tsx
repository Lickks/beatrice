/**
 * 「完成条件」区：关键结果（children）在前，下面是检查清单。命令型检查由平台在项目里跑，人工型等人确认；
 * 头部有「立即复核」，管理者可加 / 改 / 删检查。
 */
import { CheckCircle2, ChevronDown, ChevronRight, Loader2, Pencil, Plus, X } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { cn } from '@/lib/utils';

import { ProjectDialog } from '../projects/controls';
import { CheckDraftRow } from './CheckDraftRow';
import { goalApi } from './goalApi';
import { useGoalRunner } from './GoalActionBits';
import { checkDraftValid, checkInputOf, emptyCheck, type CheckDraft, type CheckState, type GoalCheck, type GoalDetail } from './model';

const fmtTime = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString() : '—');

const STATE_COLOR: Record<CheckState, string> = {
  pending: 'var(--text-tertiary)',
  running: 'var(--warning-fg)',
  passed: 'var(--diff-add-fg)',
  failed: 'var(--error-fg)',
  error: 'var(--error-fg)',
};

/** 状态文案的 key：人工型的「未检查」是「等你确认」 */
export const checkStateKey = (c: Pick<GoalCheck, 'kind' | 'state'>) => (c.kind === 'manual' && c.state === 'pending' ? 'waiting' : c.state);

const draftOf = (c: GoalCheck): CheckDraft => ({
  kind: c.kind,
  name: c.name,
  command: c.command,
  projectId: c.project_id ?? '',
  timeout: c.timeout_seconds == null ? '' : String(c.timeout_seconds),
});

function CheckDialog({ check, goalId, spaceId, open, onOpenChange }: { check: GoalCheck | null; goalId: string; spaceId: string; open: boolean; onOpenChange: (o: boolean) => void }) {
  const { t } = useTranslation('teamGoals');
  const { busy, error, run } = useGoalRunner(spaceId);
  const [draft, setDraft] = useState<CheckDraft>(() => (check ? draftOf(check) : emptyCheck()));
  const submit = async () => {
    const { kind, ...rest } = checkInputOf(draft);
    const ok = await run(() => (check ? goalApi.updateCheck(check.id, rest) : goalApi.addCheck(goalId, { kind, ...rest })));
    if (ok) onOpenChange(false);
  };
  return (
    <ProjectDialog
      open={open}
      onOpenChange={onOpenChange}
      title={check ? t('check.editTitle') : t('check.addTitle')}
      footer={
        <>
          {error && <span className="mr-auto self-center text-xs text-[var(--error-fg)]">{error}</span>}
          <Button variant="secondary" size="md" onClick={() => onOpenChange(false)}>
            {t('action.cancel')}
          </Button>
          <Button variant="primary" size="md" disabled={busy || !checkDraftValid(draft)} onClick={() => void submit()}>
            {t('check.save')}
          </Button>
        </>
      }
    >
      <CheckDraftRow draft={draft} onChange={(p) => setDraft((d) => ({ ...d, ...p }))} lockKind={!!check} />
    </ProjectDialog>
  );
}

function CheckRow({ check, spaceId, canManage, onEdit }: { check: GoalCheck; spaceId: string; canManage: boolean; onEdit: (c: GoalCheck) => void }) {
  const { t } = useTranslation('teamGoals');
  const confirm = useOptionalConfirmDialog();
  const { busy, error, run } = useGoalRunner(spaceId);
  const [open, setOpen] = useState(false);
  const stateKey = checkStateKey(check);
  const manual = check.kind === 'manual';
  const remove = async () => {
    const ok = confirm ? await confirm.confirm({ title: t('check.deleteTitle', { name: check.name }), confirmText: t('check.delete'), confirmVariant: 'destructive' }) : true;
    if (ok) await run(() => goalApi.deleteCheck(check.id));
  };
  return (
    <li className="px-3 py-2" data-check-id={check.id} data-check-state={check.state}>
      <div className="flex items-start gap-2">
        <span className="mt-0.5 shrink-0" style={{ color: STATE_COLOR[check.state] }}>
          {check.state === 'running' ? <Loader2 size={14} className="animate-spin" aria-hidden /> : <CheckCircle2 size={14} aria-hidden />}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 text-sm">
            <span className="font-medium">{check.name}</span>
            <span className="text-xs" style={{ color: STATE_COLOR[check.state] }}>
              {t(`check.state.${stateKey}`)}
            </span>
            {manual && check.state === 'passed' && check.confirmed_by_name && (
              <span className="text-xs text-[var(--text-secondary)]">{t('check.confirmedBy', { name: check.confirmed_by_name })}</span>
            )}
          </div>
          {!manual && (
            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-[var(--text-secondary)]">
              {check.project_name && <span>{check.project_name}</span>}
              <code className="font-mono [overflow-wrap:anywhere]">{check.command}</code>
              {check.checked_at && <span>{fmtTime(check.checked_at)}</span>}
              {check.ref && <span className="font-mono">{check.ref.slice(0, 8)}</span>}
            </div>
          )}
          {!manual && check.output && (
            <>
              <button type="button" className="mt-1 flex items-center gap-0.5 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
                {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                {t('check.output')}
              </button>
              {open && <pre className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-md bg-[var(--surface-hover)] p-2 font-mono text-xs">{check.output}</pre>}
            </>
          )}
          {error && <p className="mt-1 text-xs text-[var(--error-fg)]">{error}</p>}
        </div>
        {canManage && (
          <span className="flex shrink-0 items-center gap-1">
            {manual &&
              (check.state === 'passed' ? (
                <Button variant="secondary" size="xs" disabled={busy} onClick={() => void run(() => goalApi.updateCheck(check.id, { confirmed: false }))}>
                  {t('check.undo')}
                </Button>
              ) : (
                <Button variant="primary" size="xs" disabled={busy} onClick={() => void run(() => goalApi.updateCheck(check.id, { confirmed: true }))}>
                  {t('check.confirm')}
                </Button>
              ))}
            <button type="button" aria-label={t('check.edit')} className="rounded p-1 text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]" onClick={() => onEdit(check)}>
              <Pencil size={12} />
            </button>
            <button type="button" aria-label={t('check.delete')} className="rounded p-1 text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]" onClick={() => void remove()}>
              <X size={12} />
            </button>
          </span>
        )}
      </div>
    </li>
  );
}

export function DoneConditions({ goal, spaceId, canManage, canRunChecks, children }: { goal: GoalDetail; spaceId: string; canManage: boolean; canRunChecks: boolean; children: ReactNode }) {
  const { t } = useTranslation('teamGoals');
  const { busy, error, run } = useGoalRunner(spaceId);
  const [editing, setEditing] = useState<GoalCheck | 'new' | null>(null);
  const { met, total } = goal.done_progress;
  return (
    <section aria-label={t('detail.doneConditions')} className="mt-6">
      <header className="mb-2 flex items-center gap-2">
        <h2 className="text-sm font-medium">{t('detail.doneConditions')}</h2>
        <span className="text-xs text-[var(--text-tertiary)]">{t('detail.doneMet', { met, total })}</span>
        <span className="flex-1" />
        {canRunChecks && goal.checks.length > 0 && (
          <Button variant="secondary" tone="quiet" size="xxs" compact disabled={busy || goal.checks_running} onClick={() => void run(() => goalApi.runChecks(goal.id))}>
            {goal.checks_running ? t('check.running') : t('check.runNow')}
          </Button>
        )}
      </header>
      {error && <p className="mb-2 text-sm text-[var(--error-fg)]">{error}</p>}
      {children}
      <div className={cn('mt-3', goal.checks.length === 0 && !canManage && 'hidden')}>
        <div className="mb-1 flex items-center gap-2">
          <h3 className="text-xs font-medium text-[var(--text-secondary)]">{t('detail.checks')}</h3>
          <span className="flex-1" />
          {canManage && (
            <Button variant="secondary" tone="quiet" size="xxs" compact onClick={() => setEditing('new')}>
              <Plus size={12} aria-hidden />
              {t('create.addCheck')}
            </Button>
          )}
        </div>
        {goal.checks.length > 0 ? (
          <ul className="divide-y divide-[var(--border-default)] overflow-hidden rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)]" aria-label={t('detail.checks')}>
            {goal.checks.map((c) => (
              <CheckRow key={c.id} check={c} spaceId={spaceId} canManage={canManage} onEdit={setEditing} />
            ))}
          </ul>
        ) : (
          <p className="text-sm text-[var(--text-secondary)]">{t('check.none')}</p>
        )}
      </div>
      {editing && (
        <CheckDialog key={editing === 'new' ? 'new' : editing.id} check={editing === 'new' ? null : editing} goalId={goal.id} spaceId={spaceId} open onOpenChange={(o) => !o && setEditing(null)} />
      )}
    </section>
  );
}
