/**
 * SoloTeamToolsSection — Settings → 个性化 下的「Solo 会话可以操作团队空间」开关。
 *
 * 开(默认)：Solo 会话里的 AI 能以你本人身份建任务、评论、查任务，权限和你在团队空间里
 * 自己操作一样；关：新开 / 接回的会话不再带团队工具，已有令牌立即作废。
 * 事实源是 Server 上的用户设置（`GET/PATCH /team/v1/me` 的 `solo_team_tools`）。
 */

import { useTranslation } from 'react-i18next';

import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { saveTeamMe, useTeamMe } from '@/features/team/useTeamMe';

export function SoloTeamToolsSection() {
  const { t } = useTranslation();
  const me = useTeamMe();
  if (!me) return null;

  return (
    <div className="flex flex-col gap-[14px]">
      <h3 className="text-16 font-medium leading-[1.2] text-[var(--settings-section-title)]">
        {t('settings.soloTeamTools.title')}
      </h3>

      <div
        className={cn(
          'flex items-center justify-between gap-3 rounded-xl px-4 py-4',
          'bg-[var(--settings-theme-card-bg)]',
          'border border-[var(--settings-theme-card-border)]',
        )}
      >
        <div className="flex min-w-0 flex-col gap-1">
          <p
            className="text-13 font-medium text-[var(--settings-section-sublabel)]"
            style={{ letterSpacing: '0.12px' }}
          >
            {t('settings.soloTeamTools.label')}
          </p>
          <p className="text-12 leading-[1.4] text-[var(--text-secondary)]">
            {t('settings.soloTeamTools.hint')}
          </p>
        </div>

        <Switch
          checked={me.solo_team_tools !== false}
          onCheckedChange={(next) => {
            saveTeamMe({ solo_team_tools: next }).catch(() =>
              toast.error(t('settings.soloTeamTools.saveFailed')),
            );
          }}
          aria-label={t('settings.soloTeamTools.toggleAria')}
        />
      </div>
    </div>
  );
}
