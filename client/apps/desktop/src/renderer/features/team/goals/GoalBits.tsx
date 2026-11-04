/**
 * 目标的小件：状态图标、「停滞」标、走势小图、负责人选择器（数字员工 / 小队）、任务属性栏里的「所属目标」选择器。
 */
import { AlertTriangle, CircleUser, Target } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

import { useIssueCatalog } from '../issues/catalog';
import { StatusIcon } from '../issues/icons';
import type { TeamStatus } from '../issues/types';
import { ActorAvatar, ActorFace } from '../avatar/ActorAvatar';
import { OptionsPicker, PropertyButton, type PickerOption } from '../issues/pickers';
import { GOAL_STATUS_LOOK, type GoalStatus, sparkPoints, useGoals } from './model';

export function GoalStatusIcon({ status, className }: { status: GoalStatus; className?: string }) {
  const look = GOAL_STATUS_LOOK[status] ?? GOAL_STATUS_LOOK.planning;
  // 只借状态圈的形状和颜色（待检查画 3/4 圈要 key）
  return <StatusIcon status={{ key: look.key, category: look.category, color: look.color } as TeamStatus} className={className} />;
}

/** 停滞：和「阻塞」「运行失败」同一个红（要人管）。 */
export function GoalStalledTag({ className }: { className?: string }) {
  const { t } = useTranslation('teamGoals');
  return (
    <span
      className={cn(
        'inline-flex h-5 shrink-0 items-center gap-1 rounded-full bg-[var(--error-bg)] px-1.5 text-xs font-medium text-[var(--error-fg)]',
        className,
      )}
      data-testid="goal-stalled-tag"
    >
      <AlertTriangle className="h-3 w-3" aria-hidden />
      {t('stalled.tag')}
    </span>
  );
}

/** 关键结果走势小图：折线 + 目标值虚线；达标时折线用「已完成」蓝，否则用正文色。 */
export function Sparkline({ values, target, met, width = 120, height = 32 }: { values: number[]; target: number; met: boolean; width?: number; height?: number }) {
  const { points, targetY } = sparkPoints(values, target, width, height);
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden className="shrink-0 overflow-visible" data-testid="kr-sparkline">
      <line x1={0} x2={width} y1={targetY} y2={targetY} stroke="var(--text-tertiary)" strokeWidth={1} strokeDasharray="3 3" />
      <polyline
        points={points}
        fill="none"
        stroke={met ? GOAL_STATUS_LOOK.achieved.color : 'var(--text-secondary)'}
        strokeWidth={1.6}
        strokeLinejoin="round"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** 目标负责人：数字员工或小队；值是 `employee:<id>` / `squad:<id>`，空串 = 没选。 */
export function OwnerPicker({ value, onChange }: { value: string; onChange: (key: string) => void }) {
  const { t } = useTranslation('teamGoals');
  const catalog = useIssueCatalog();
  const options: PickerOption[] = [
    ...catalog.employees
      .filter((e) => !e.archived_at)
      .map((e) => ({ value: `employee:${e.id}`, label: e.name, group: t('field.employees'), icon: <ActorFace name={e.name} type="employee" id={e.id} /> })),
    ...catalog.squads.map((s) => ({ value: `squad:${s.id}`, label: s.name, group: t('field.squads'), icon: <ActorFace name={s.name} type="squad" id={s.id} /> })),
  ];
  const at = value.indexOf(':');
  const name = at > 0 ? catalog.actorName(value.slice(0, at), value.slice(at + 1)) : '';
  return (
    <OptionsPicker
      ariaLabel={t('field.owner')}
      options={options}
      selected={[value]}
      onSelect={onChange}
      trigger={
        <PropertyButton
          aria-label={t('field.owner')}
          icon={name ? <ActorAvatar name={name} type={value.slice(0, at)} id={value.slice(at + 1)} hoverCard /> : <CircleUser className="h-4 w-4 text-[var(--text-tertiary)]" />}
          label={name}
          placeholder={t('field.ownerNone')}
        />
      }
    />
  );
}

/** 任务属性栏「所属目标」：列出进行中的目标（已达成 / 已取消的不挂新任务），可清除。 */
export function GoalPicker({
  spaceId,
  value,
  onChange,
}: {
  spaceId: string;
  value: { id: string; title: string; status: GoalStatus } | null;
  onChange: (goalId: string | null) => void;
}) {
  const { t } = useTranslation('teamGoals');
  const { goals } = useGoals(spaceId);
  const icon = <Target className="h-3.5 w-3.5 text-[var(--text-tertiary)]" />;
  const options: PickerOption[] = [
    { value: 'none', label: t('picker.none'), icon, empty: true },
    ...goals
      .filter((g) => g.status !== 'achieved' && g.status !== 'cancelled')
      .map((g) => ({ value: g.id, label: g.title, icon: <GoalStatusIcon status={g.status} /> })),
  ];
  return (
    <OptionsPicker
      ariaLabel={t('field.goal')}
      options={options}
      selected={[value?.id ?? 'none']}
      onSelect={(v) => onChange(v === 'none' ? null : v)}
      trigger={
        <PropertyButton
          aria-label={t('field.goal')}
          icon={value ? <GoalStatusIcon status={value.status} /> : icon}
          label={value?.title}
          placeholder={t('picker.none')}
        />
      }
    />
  );
}
