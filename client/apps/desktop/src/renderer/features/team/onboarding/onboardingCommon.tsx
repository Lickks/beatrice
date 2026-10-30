/**
 * Team 首次引导里各处共用的小件（页面本身在 TeamOnboarding，带着窗口按钮等整页的东西，这里不引）：
 * 引导页地址、要不要进引导、进度文字、走完 / 跳过。
 */
import { useTranslation } from 'react-i18next';

import { completeOnboarding } from '../useTeamMe';

export const ONBOARDING_PATH = '/team-onboarding';

/** 需要首次引导：资料取到了、没走过引导、一个团队空间都没有 */
export function needsOnboarding(me: { onboarded_at?: string | null } | null, spaceCount: number): boolean {
  return Boolean(me) && !me!.onboarded_at && spaceCount === 0;
}

export const STEPS = ['about', 'space', 'beatrice'] as const;
export type Step = (typeof STEPS)[number];

/** 「第 N 步，共 3 步 · 名称」 */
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
