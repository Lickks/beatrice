/**
 * 设置·评论（照 Multica preferences-tab 的「评论与聊天」）：评论栏吸底、回复正在运行的数字员工时的默认方式。
 * 只存本机（comments/composerPrefs），不分团队空间。
 */
import { useTranslation } from 'react-i18next';

import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';

import { setComposerPrefs, useComposerPrefs, type RunningReply } from '../../comments/composerPrefs';
import { SelectField } from '@/components/ui/select';
import { SettingsSection, SettingsTab } from './SettingsLayout';

export function CommentsSettings() {
  const { t } = useTranslation('teamIssues');
  const prefs = useComposerPrefs();
  const options: { value: RunningReply; label: string }[] = [
    { value: 'steer', label: t('prefs.runningReply.steer') },
    { value: 'after_run', label: t('prefs.runningReply.after_run') },
  ];
  return (
    <SettingsTab>
      <SettingsSection title={t('prefs.title')} description={t('prefs.description')}>
        <div className={cn(SETTINGS_CARD_CLASS, 'divide-y divide-[var(--settings-theme-card-border)]')}>
          <div className="flex items-center gap-4 px-4 py-3">
            <div className="min-w-0 flex-1 text-13 font-medium">{t('prefs.sticky')}</div>
            <Switch checked={prefs.sticky} aria-label={t('prefs.sticky')} onCheckedChange={(sticky) => setComposerPrefs({ sticky })} />
          </div>
          <div className="flex items-center gap-4 px-4 py-3">
            <div className="min-w-0 flex-1">
              <div className="text-13 font-medium">{t('prefs.runningReply.title')}</div>
              <div className="mt-0.5 text-12 text-muted-foreground">{t('prefs.runningReply.hint')}</div>
            </div>
            <SelectField
              value={prefs.runningReply}
              options={options}
              ariaLabel={t('prefs.runningReply.title')}
              onValueChange={(runningReply) => setComposerPrefs({ runningReply })}
              className="w-44"
            />
          </div>
        </div>
      </SettingsSection>
    </SettingsTab>
  );
}
