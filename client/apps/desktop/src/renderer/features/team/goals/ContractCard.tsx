/**
 * 「委托单」卡片：范围、约束（平台强制 / 仅提醒）、停止条件（平台判断 / 员工自报）、版本历史；管理者可改。
 * 合并审批旁懒加载各项目的合并保护是否生效。
 */
import { useQuery } from '@tanstack/react-query';
import { ChevronDown, ChevronRight, Pencil } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';

import { ProjectDialog } from '../projects/controls';
import { teamQueryClient } from '../query/client';
import { goalMergeProtectionOptions, goalVersionsOptions } from '../query/pageQueries';
import { fmtTokens } from '../usage/model';
import { ContractFields } from './ContractFields';
import { goalApi } from './goalApi';
import { useGoalRunner } from './GoalActionBits';
import { contractDraftOf, contractDraftValid, contractFields, contractPatch, type ContractDraft, type TeamGoal } from './model';

const fmtTime = (iso: string) => new Date(iso).toLocaleString();

/** 委托单字段名按当前语言列出来（版本历史、时间线共用）。 */
export function useContractFieldList(): (keys: string[]) => string {
  const { t } = useTranslation('teamGoals');
  return (keys) => keys.map((k) => t(`contract.fieldName.${k}`, { defaultValue: k })).join(t('contract.fieldSep'));
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="mt-3">
      <div className="mb-1 text-xs font-medium text-[var(--text-secondary)]">{title}</div>
      <ul className="space-y-1 text-sm">{children}</ul>
    </div>
  );
}

function MergeProtectionLines({ goal, spaceId }: { goal: TeamGoal; spaceId: string }) {
  const { t } = useTranslation('teamGoals');
  const query = useQuery(goalMergeProtectionOptions(spaceId, goal.id, true), teamQueryClient);
  if (query.isLoading) return <span className="block text-xs text-[var(--text-tertiary)]">{t('contract.protection.loading')}</span>;
  if (query.isError) return <span className="block text-xs text-[var(--text-tertiary)]">{t('contract.protection.failed')}</span>;
  return (
    <ul className="mt-0.5 space-y-0.5" aria-label={t('contract.protection.title')}>
      {(query.data ?? []).map((p) => {
        const ok = p.state === 'protected';
        return (
          <li key={p.project_id} className={ok ? 'text-xs text-[var(--text-secondary)]' : 'text-xs text-[var(--error-fg)]'} data-protection-state={p.state}>
            {p.project_name} · {ok ? t('contract.protection.protected') : t('contract.protection.notEffective', { reason: p.detail || t(`contract.protection.${p.state}`) })}
          </li>
        );
      })}
    </ul>
  );
}

function ContractDialog({ goal, spaceId, onClose }: { goal: TeamGoal; spaceId: string; onClose: () => void }) {
  const { t } = useTranslation('teamGoals');
  const { busy, error, run } = useGoalRunner(spaceId);
  const [draft, setDraft] = useState<ContractDraft>(() => contractDraftOf(goal));
  const [mergeApproval, setMergeApproval] = useState(goal.require_merge_approval);
  const submit = async () => {
    const patch = contractPatch(goal, { ...contractFields(draft), require_merge_approval: mergeApproval });
    if (Object.keys(patch).length === 0 || (await run(() => goalApi.patch(goal.id, patch)))) onClose();
  };
  return (
    <ProjectDialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={t('contract.editTitle')}
      width={600}
      footer={
        <>
          {error && <span className="mr-auto self-center text-xs text-[var(--error-fg)]">{error}</span>}
          <Button variant="secondary" size="md" onClick={onClose}>
            {t('action.cancel')}
          </Button>
          <Button variant="primary" size="md" disabled={busy || !contractDraftValid(draft)} onClick={() => void submit()}>
            {t('contract.save')}
          </Button>
        </>
      }
    >
      <ContractFields draft={draft} onChange={(p) => setDraft((d) => ({ ...d, ...p }))} ownerEmployeeId={goal.owner_type === 'employee' ? goal.owner_id : ''} />
      <div className="mb-3 flex items-center justify-between gap-3">
        <span>
          <span className="block text-sm">{t('contract.mergeApproval')}</span>
          <span className="block text-xs text-muted-foreground">{goal.require_plan_confirm ? t('contract.mergeApprovalLocked') : t('contract.mergeApprovalHint')}</span>
        </span>
        <Switch checked={mergeApproval} disabled={goal.require_plan_confirm} onCheckedChange={setMergeApproval} aria-label={t('contract.mergeApproval')} />
      </div>
    </ProjectDialog>
  );
}

export function ContractCard({ goal, spaceId, canManage, usedTokens }: { goal: TeamGoal; spaceId: string; canManage: boolean; usedTokens: number }) {
  const { t } = useTranslation('teamGoals');
  const fieldList = useContractFieldList();
  const [history, setHistory] = useState(false);
  const [editing, setEditing] = useState(false);
  const versions = useQuery(goalVersionsOptions(spaceId, goal.id, history), teamQueryClient);
  const none = <span className="text-[var(--text-tertiary)]">{t('contract.none')}</span>;
  const hosts = goal.ssh_hosts;
  return (
    <section aria-label={t('contract.title')} className="mt-6 rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)] p-3.5" data-testid="goal-contract">
      <header className="flex items-center gap-2">
        <h2 className="text-sm font-medium">{t('contract.title')}</h2>
        <button
          type="button"
          className="flex items-center gap-0.5 rounded px-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
          aria-expanded={history}
          aria-label={t('contract.history')}
          onClick={() => setHistory((v) => !v)}
        >
          {history ? <ChevronDown size={12} /> : <ChevronRight size={12} />}v{goal.contract_version}
        </button>
        <span className="flex-1" />
        {canManage && (
          <Button variant="secondary" tone="quiet" size="xxs" compact onClick={() => setEditing(true)}>
            <Pencil size={12} aria-hidden />
            {t('contract.edit')}
          </Button>
        )}
      </header>

      {history && (
        <ol className="mt-2 space-y-1 rounded-lg bg-[var(--surface-hover)] px-3 py-2 text-xs" aria-label={t('contract.history')}>
          {(versions.data ?? []).map((v) => (
            <li key={v.id}>
              <span className="font-medium">v{v.version}</span> · {fieldList(v.changed) || t('contract.created')} · {v.author_name} · {fmtTime(v.created_at)}
            </li>
          ))}
          {versions.isLoading && <li className="text-[var(--text-tertiary)]">{t('contract.protection.loading')}</li>}
        </ol>
      )}

      <Group title={t('contract.scope')}>
        <li>{goal.scope || none}</li>
        {goal.scope_projects.length > 0 && <li className="text-xs text-[var(--text-secondary)]">{goal.scope_projects.map((p) => p.name).join('、')}</li>}
      </Group>

      <Group title={t('contract.enforced')}>
        <li>
          <span className="text-[var(--text-secondary)]">{t('contract.protectedPaths')}：</span>
          {goal.protected_paths.length ? <span className="font-mono text-xs">{goal.protected_paths.join('、')}</span> : none}
        </li>
        <li>
          <span className="text-[var(--text-secondary)]">{t('contract.tokenBudget')}：</span>
          {goal.token_budget == null ? t('contract.unlimited') : t('contract.budgetUsed', { used: fmtTokens(usedTokens), limit: fmtTokens(goal.token_budget) })}
        </li>
        <li>
          <span className="text-[var(--text-secondary)]">{t('contract.mergeApproval')}：</span>
          {goal.require_merge_approval ? t('contract.on') : t('contract.off')}
          {goal.require_merge_approval && <MergeProtectionLines goal={goal} spaceId={spaceId} />}
        </li>
        <li>
          <span className="text-[var(--text-secondary)]">{t('contract.sshHosts')}：</span>
          {hosts == null ? t('contract.unlimited') : hosts.length ? <span className="font-mono text-xs">{hosts.join('、')}</span> : t('contract.sshNone')}
        </li>
      </Group>
      <Group title={t('contract.reminder')}>
        <li>{goal.constraints || none}</li>
      </Group>

      <Group title={t('contract.stopPlatform')}>
        {goal.token_budget != null && <li>{t('contract.stop.budget')}</li>}
        {goal.fail_limit != null && <li>{t('contract.stop.failures', { n: goal.fail_limit })}</li>}
        {goal.due_date && <li>{t('contract.stop.deadline', { date: goal.due_date })}</li>}
        {goal.protected_paths.length > 0 && <li>{t('contract.stop.protected')}</li>}
        <li>{t('contract.stop.stalled', { n: goal.stall_threshold })}</li>
      </Group>
      <Group title={t('contract.stopSelf')}>
        <li>{goal.stop_when || none}</li>
      </Group>
      {editing && <ContractDialog goal={goal} spaceId={spaceId} onClose={() => setEditing(false)} />}
    </section>
  );
}
