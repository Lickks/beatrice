/**
 * 设置·通知（照 Multica notifications-tab）：6 个收件箱通知组的开关 + 「系统通知」（桌面在后台时弹系统横幅），
 * 按团队空间、按人保存。关掉的组仍记在任务动态里，只是不进收件箱；表情、子任务全部结束等少数类型始终投递。
 * 系统通知只控制横幅，不改变收件箱本身。
 */
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';

import { Switch } from '@/components/ui/switch';
import { toast } from '@/lib/toast';
import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
import { cn } from '@/lib/utils';

import { teamApi } from '../../api';
import { LoadFailed } from '../../components/LoadStates';
import { teamQueryClient } from '../../query/client';
import { notificationPrefsOptions } from '../../query/pageQueries';
import { useTeamSpaceId } from '../../nav';
import { SettingsSection, SettingsTab } from './SettingsLayout';

export const NOTIFICATION_GROUPS = [
  'assignments',
  'status_changes',
  'comments',
  'mentions',
  'updates',
  'agent_activity',
] as const;

type PrefKey = (typeof NOTIFICATION_GROUPS)[number] | 'system_notifications';
type Prefs = Partial<Record<PrefKey, 'all' | 'muted'>>;

export function NotificationsSettings() {
  const { t } = useTranslation('teamInbox');
  const spaceId = useTeamSpaceId();
  const path = `/team/v1/spaces/${encodeURIComponent(spaceId)}/notification-preferences`;
  const options = notificationPrefsOptions(spaceId);
  const query = useQuery(options, teamQueryClient);
  // 没取到就是没有：不能当作「全开」再拿空对象去覆盖服务端已有的设置，开关禁用、给重试
  const prefs: Prefs | null = query.data ?? null;
  const loadFailed = query.isError && !query.data;
  const setPrefs = (next: Prefs) => teamQueryClient.setQueryData(options.queryKey, next);
  const load = () => void teamQueryClient.invalidateQueries({ queryKey: options.queryKey });

  const toggle = async (key: PrefKey, enabled: boolean) => {
    // 在缓存里最新的设置上改这一项（PUT 是整份覆盖，连点几项时不能拿渲染时的旧值）
    const current = teamQueryClient.getQueryData<Prefs>(options.queryKey);
    if (!current) return;
    const next: Prefs = { ...current };
    if (enabled) delete next[key];
    else next[key] = 'muted';
    setPrefs(next);
    try {
      await teamApi.put(path, { preferences: next });
    } catch {
      toast.error(t('settings.failed'));
      load();
    }
  };

  return (
    <SettingsTab>
      <SettingsSection title={t('settings.title')} description={t('settings.description')}>
        {loadFailed && <LoadFailed className="p-4" message={query.error?.message} onRetry={load} />}
        <div className={cn(SETTINGS_CARD_CLASS, 'divide-y divide-[var(--settings-theme-card-border)]')}>
          {NOTIFICATION_GROUPS.map((key) => (
            <div key={key} className="flex items-center gap-4 px-4 py-3">
              <div className="min-w-0 flex-1">
                <div className="text-13 font-medium">{t(`settings.groups.${key}.label`)}</div>
                <div className="mt-0.5 text-12 text-muted-foreground">{t(`settings.groups.${key}.description`)}</div>
              </div>
              <Switch
                checked={prefs ? prefs[key] !== 'muted' : true}
                disabled={!prefs}
                aria-label={t(`settings.groups.${key}.label`)}
                onCheckedChange={(checked) => void toggle(key, checked)}
              />
            </div>
          ))}
        </div>
      </SettingsSection>
      <SettingsSection title={t('settings.system.title')} description={t('settings.system.description')}>
        <div className={SETTINGS_CARD_CLASS}>
          <div className="flex items-center gap-4 px-4 py-3">
            <div className="min-w-0 flex-1 text-13 font-medium">{t('settings.system.label')}</div>
            <Switch
              checked={prefs ? prefs.system_notifications !== 'muted' : true}
              disabled={!prefs}
              aria-label={t('settings.system.label')}
              onCheckedChange={(checked) => void toggle('system_notifications', checked)}
            />
          </div>
        </div>
      </SettingsSection>
    </SettingsTab>
  );
}
