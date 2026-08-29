/**
 * PromptRecommendationSection — 设置 → 个性化下的「输入框推荐提示词」开关。
 *
 * main 的 <userData>/prompt-recommendation-settings.json 是 source of truth
 * (按账户隔离)。renderer 只负责渲染与提交;关掉后不再发起 predict-prompt,
 * 也就不再产生 Server 的 model_oneshot 调用。
 */

import { useTranslation } from 'react-i18next';

import { Switch } from '@/components/ui/switch';
import { usePromptRecommendationPreference } from '@/hooks/usePromptRecommendationPreference';

export function PromptRecommendationSection() {
  const { t } = useTranslation();
  const { enabled, setEnabled } = usePromptRecommendationPreference();

  return (
    <div className="flex flex-col gap-[14px]">
      <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)] p-4">
        <div className="flex min-w-0 flex-col gap-1">
          <p className="text-13 font-medium text-[var(--settings-section-sublabel)]">
            {t('settings.promptRecommendation.label')}
          </p>
          <p className="text-12 leading-[1.4] text-[var(--settings-section-sublabel)] opacity-70">
            {t('settings.promptRecommendation.description')}
          </p>
        </div>

        <Switch
          checked={enabled}
          onCheckedChange={setEnabled}
          aria-label={t('settings.promptRecommendation.toggleAria')}
        />
      </div>
    </div>
  );
}
