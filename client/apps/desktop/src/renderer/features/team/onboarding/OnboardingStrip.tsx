/**
 * Team 首次引导里各处共用的小件（页面本身在 TeamOnboarding，带着窗口按钮等整页的东西，这里不引）：
 * 地址标记、要不要进引导、进度文字、在团队空间里那两步顶上的进度条。
 */
import { Sparkles } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';

import { completeOnboarding } from '../useTeamMe';

/** 后两步页面地址上的标记 */
export const ONBOARDING_PARAM = 'onboarding';
export const ONBOARDING_PATH = '/team-onboarding';

/** 需要首次引导：资料取到了、没走过引导、一个团队空间都没有 */
export function needsOnboarding(me: { onboarded_at?: string | null } | null, spaceCount: number): boolean {
  return Boolean(me) && !me!.onboarded_at && spaceCount === 0;
}

export const STEPS = ['about', 'space', 'employee', 'issue'] as const;
export type Step = (typeof STEPS)[number];

/** 「第 N 步，共 4 步 · 名称」 */
export function Progress({ step }: { step: Step }) {
  const { t } = useTranslation('teamSpaces');
  return (
    <span className="text-12 uppercase tracking-wider text-[var(--text-secondary)]">
      {t('onboarding.progress', { n: STEPS.indexOf(step) + 1, total: STEPS.length, name: t(`onboarding.steps.${step}`) })}
    </span>
  );
}

/** 跳过：记下走过了引导（失败也不拦人，下次还会再见到引导） */
export async function finish(): Promise<void> {
  await completeOnboarding().catch(() => undefined);
}

/**
 * 后两步（在团队空间里）页面顶上的进度条：第几步、在做什么、「跳过引导」。
 */
export function OnboardingStrip({ step, onSkip }: { step: 'employee' | 'issue'; onSkip: () => void }) {
  const { t } = useTranslation('teamSpaces');
  return (
    <div
      role="status"
      data-onboarding-strip={step}
      className="flex shrink-0 items-center gap-3 border-b border-[var(--border-default)] bg-[color-mix(in_srgb,var(--accent-cta-bg)_6%,transparent)] px-6 py-2 text-13"
    >
      <Sparkles size={14} className="shrink-0 text-[var(--accent-cta-bg)]" aria-hidden />
      <span className="min-w-0 flex-1 truncate">
        {t('onboarding.progress', { n: STEPS.indexOf(step) + 1, total: STEPS.length, name: t(`onboarding.steps.${step}`) })}
        <span className="text-[var(--text-secondary)]"> · {t(`onboarding.hint.${step}`)}</span>
      </span>
      <Button variant="secondary" tone="quiet" size="xs" onClick={() => void finish().then(onSkip)}>
        {t('onboarding.skipGuide')}
      </Button>
    </div>
  );
}
