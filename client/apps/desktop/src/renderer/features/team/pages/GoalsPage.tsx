/**
 * 目标列表：页头照项目列表（图标、大标题、个数、右侧「新建目标」），按状态分组（规划中 / 进行中 / 待确认达成 / 已达成 / 已取消），
 * 每行：状态圈、标题（子目标前有 ↳）、停滞标（红，排在组内最前）、负责人、关键结果达标数、截止日期。点行进详情。
 */
import { CornerDownRight, Plus, Target } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { Button } from '@/components/ui/button';

import { SkeletonRows } from '../components/LoadStates';
import { TeamPage } from '../components/TeamPage';
import { CreateGoalDialog } from '../goals/CreateGoalDialog';
import { GoalStalledTag, GoalStatusIcon } from '../goals/GoalBits';
import { goalProgress, groupGoals, useGoals } from '../goals/model';
import { EmptyState } from '../inbox/EmptyState';
import { IssueCatalogProvider } from '../issues/catalog';
import { ActorAvatar } from '../issues/pickers';
import { teamPath, useTeamSpaceId } from '../nav';
import { ProgressBar } from '../projects/controls';

export function GoalsPage() {
  const spaceId = useTeamSpaceId();
  return (
    <IssueCatalogProvider spaceId={spaceId}>
      <Goals spaceId={spaceId} />
    </IssueCatalogProvider>
  );
}

function Goals({ spaceId }: { spaceId: string }) {
  const { t } = useTranslation('teamGoals');
  const navigate = useNavigate();
  const { goals, loaded, error } = useGoals(spaceId);
  const [creating, setCreating] = useState(false);
  const groups = groupGoals(goals);
  const empty = loaded && goals.length === 0;
  // 页头按钮始终在：加载完发现是空列表时不换位置，免得刚按下的按钮被卸掉、对话框打不开
  const newButton = (
    <Button variant="cta" size="md" compact onClick={() => setCreating(true)}>
      <Plus className="h-3.5 w-3.5" />
      {t('page.new')}
    </Button>
  );

  return (
    <TeamPage
      title={t('page.title')}
      icon={Target}
      count={loaded ? t('page.count', { count: goals.length }) : undefined}
      actions={newButton}
    >
      <div className="flex flex-col gap-5 px-6 py-4">
        {error && <p className="text-sm text-[var(--error-fg)]">{error}</p>}
        {!loaded && <SkeletonRows rows={6} className="p-0" />}
        {empty && <EmptyState icon={Target} title={t('page.empty')} hint={t('page.emptyHint')} />}
        {groups.map(({ status, goals: rows }) => (
          <section key={status} aria-label={t(`status.${status}`)}>
            <h2 className="mb-1.5 flex items-center gap-2 px-1 text-xs font-medium text-[var(--text-secondary)]">
              <GoalStatusIcon status={status} />
              {t(`status.${status}`)}
              <span className="tabular-nums text-[var(--text-tertiary)]">{rows.length}</span>
            </h2>
            <ul className="overflow-hidden rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)]">
              {rows.map((g) => {
                const { met, total } = goalProgress(g);
                return (
                  <li key={g.id} className="border-b border-[var(--border-default)] last:border-b-0">
                    <button
                      type="button"
                      className="flex w-full items-center gap-3 px-4 py-2 text-left text-sm hover:bg-[var(--surface-hover)]"
                      onClick={() => navigate(teamPath(spaceId, `goals/${g.id}`))}
                      data-goal-id={g.id}
                    >
                      <span className="flex min-w-0 flex-1 items-center gap-2">
                        {g.parent_id && <CornerDownRight size={13} className="shrink-0 text-[var(--text-tertiary)]" aria-label={t('field.subGoal')} />}
                        <span className="truncate" title={g.title}>{g.title}</span>
                        {g.stalled && <GoalStalledTag />}
                      </span>
                      <span className="flex w-36 shrink-0 items-center gap-1.5 truncate text-[var(--text-secondary)]">
                        <ActorAvatar name={g.owner_name} type={g.owner_type} id={g.owner_id} hoverCard />
                        <span className="truncate">{g.owner_name}</span>
                      </span>
                      <span className="w-28 shrink-0" title={t('field.krProgressHint')}>
                        <ProgressBar done={met} total={total} />
                      </span>
                      <span className="w-24 shrink-0 text-right text-xs tabular-nums text-[var(--text-secondary)]">
                        {g.due_date ?? '—'}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
      </div>
      <CreateGoalDialog
        open={creating}
        onOpenChange={setCreating}
        spaceId={spaceId}
        goals={goals}
        onCreated={(g) => navigate(teamPath(spaceId, `goals/${g.id}`))}
      />
    </TeamPage>
  );
}
