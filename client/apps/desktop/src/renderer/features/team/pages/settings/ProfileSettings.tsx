/**
 * 设置·个人资料（照 Multica account-tab 名字头像、「关于你」+ preferences-tab「时区」）：按人存，所有团队空间共用。
 * 名字和头像和应用设置的资料卡是同一份（存 Server）：这里原地改，名字失焦 / 回车就存，点头像选图就存（保存中 / 已保存显示在小节标题右侧），
 * 不开对话框（共用的 ProfileEditDialog 只给 Solo 应用设置用）。
 * 「关于你」在你是所有者的数字员工每次运行时带给它（最多 2000 字），失焦自动保存。
 * 时区用于 Team 里的唤醒时间、用量按天统计，以及新建自动化 / 唤醒的默认时区；「跟随系统」就用这台电脑的时区。
 */
import { Globe, RotateCcw } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  SETTINGS_CARD_CLASS,
  SETTINGS_ROW_DIVIDER_CLASS,
  SETTINGS_ROW_HINT_CLASS,
  SETTINGS_ROW_LABEL_CLASS,
} from '@/components/settings/settingsRowClasses';
import { Input, Textarea } from '@/components/ui/input';
import { useAuth } from '@/contexts/AuthContext';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { TeamTip } from '../../components/TeamTip';
import { decodeTeamError } from '../../api';
import { timezoneCity, timezoneOffset } from '../../autopilots/autopilotData';
import { FieldButton, useTimezoneOptions } from '../../autopilots/ScheduleEditor';
import { OptionsPicker } from '../../issues/pickers';
import { Switch } from '@/components/ui/switch';
import { systemTimezone } from '../../timezone';
import { MemberFace } from '../../members/MemberBits';
import { saveTeamMe, useTeamMe, type TeamMe } from '../../useTeamMe';
import { SettingsSaveState, SettingsSection, SettingsTab, useSaveStatus } from './SettingsLayout';

/** 照 Multica MaxProfileDescriptionLen */
const MAX_DESCRIPTION = 2000;

export function ProfileSettings() {
  const { t } = useTranslation('teamSpaces');
  const { t: ta } = useTranslation('teamAutopilots');
  const { t: tc } = useTranslation();
  const me = useTeamMe();
  const { user } = useAuth();
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const [desc, setDesc] = useState<string | null>(null);
  // 拿到资料后填一次；之后以本地编辑为准，保存成功由 useTeamMe 带回同样的值
  useEffect(() => {
    if (me && desc === null) setDesc(me.profile_description ?? '');
  }, [me, desc]);
  const name = user?.name || me?.display_name || '';
  // 头像 / 名字由主进程广播回来后以最新值为准
  useEffect(() => setNameDraft(null), [name]);
  const tz = me?.timezone ?? '';
  const system = systemTimezone();
  const zones = useTimezoneOptions(tz || system);
  const saving = useSaveStatus();
  if (!me || desc === null) return null;

  const tooLong = desc.length > MAX_DESCRIPTION;
  const save = async (patch: Pick<TeamMe, 'profile_description' | 'timezone' | 'solo_quota_auto_resume' | 'team_quota_auto_retry'>) => {
    try {
      await saving.run(() => saveTeamMe(patch));
    } catch (error) {
      toast.error(decodeTeamError(error).message || t('profile.failed'));
    }
  };
  const saveDesc = () => {
    if (!tooLong && desc.trim() !== (me.profile_description ?? '')) void save({ profile_description: desc });
  };
  const saveQuotaSetting = (key: 'solo_quota_auto_resume' | 'team_quota_auto_retry', value: boolean) => {
    void save({ [key]: value });
  };
  const systemLabel = t('profile.timezoneSystem', { city: timezoneCity(ta, system) });

  // 名字和头像走和应用设置资料卡同一个 IPC（直写 Server）；name: null = 不改名
  const saveIdentity = async (params: Parameters<typeof window.electronAPI.profileUpdate>[0]) => {
    try {
      const result = await saving.run(() => window.electronAPI.profileUpdate(params));
      // 只存在本机、没同步到 Server：不算「已保存」，给黄色提示
      if (result?.synced === false) {
        saving.reset();
        toast.warning(tc('settings.userProfile.edit.savedLocally'));
      }
    } catch {
      toast.error(tc('settings.userProfile.edit.saveFailed'));
    }
  };
  const saveName = () => {
    const next = (nameDraft ?? name).trim();
    setNameDraft(null);
    if (next && next !== name) void saveIdentity({ name: next, avatar: { type: 'keep' } });
  };
  const chooseAvatar = async () => {
    try {
      const picked = await window.electronAPI.profileChooseAvatar();
      if (picked.canceled || !picked.filePath) return;
      await saveIdentity({ name: null, avatar: { type: 'set', filePath: picked.filePath } });
    } catch {
      toast.error(tc('settings.userProfile.edit.avatarInvalid'));
    }
  };
  return (
    <SettingsTab>
      <SettingsSection title={t('profile.section')} description={t('profile.sectionHint')} action={<SettingsSaveState status={saving.status} />}>
        <div className={SETTINGS_CARD_CLASS}>
          <div data-settings-anchor="identity" className="grid items-center gap-2 px-4 py-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] sm:gap-6">
            <div className="min-w-0">
              <div className={SETTINGS_ROW_LABEL_CLASS}>{t('profile.identity')}</div>
              <p className={cn(SETTINGS_ROW_HINT_CLASS, 'mt-1')}>{t('profile.identityHint')}</p>
            </div>
            <div className="flex min-w-0 items-center gap-3">
              <TeamTip text={t('profile.changeAvatar')}>
                <button type="button" aria-label={t('profile.changeAvatar')} onClick={() => void chooseAvatar()}
                  className="shrink-0 rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]">
                  <MemberFace avatar={user?.avatar ?? undefined} name={name} className="h-9 w-9 text-14" />
                </button>
              </TeamTip>
              <Input className="min-w-0 flex-1" size="sm" ariaLabel={t('profile.identity')} maxLength={40}
                value={nameDraft ?? name} onChange={setNameDraft} onBlur={saveName}
                onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()} />
              {user?.avatar && (
                <TeamTip text={tc('settings.userProfile.edit.resetAvatar')}>
                  <button type="button" aria-label={tc('settings.userProfile.edit.resetAvatar')}
                    onClick={() => void saveIdentity({ name: null, avatar: { type: 'reset' } })}
                    className="shrink-0 rounded-full p-1 text-[var(--text-tertiary)] hover:text-[var(--text-primary)]">
                    <RotateCcw size={14} />
                  </button>
                </TeamTip>
              )}
            </div>
          </div>
          <div className={SETTINGS_ROW_DIVIDER_CLASS} />
          <div data-settings-anchor="quota-retry" className="grid items-center gap-2 px-4 py-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] sm:gap-6">
            <div className="min-w-0">
              <div className={SETTINGS_ROW_LABEL_CLASS}>额度恢复后自动重试</div>
              <p className={cn(SETTINGS_ROW_HINT_CLASS, 'mt-1')}>Solo 和 Team 分开控制。关闭后对应模式需要手动继续。</p>
            </div>
            <div className="flex flex-col gap-2">
              <label className="flex items-center justify-between gap-3 text-13"><span>Solo 自动继续</span><Switch checked={me.solo_quota_auto_resume !== false} onCheckedChange={(v) => saveQuotaSetting('solo_quota_auto_resume', v)} /></label>
              <label className="flex items-center justify-between gap-3 text-13"><span>Team 自动重试</span><Switch checked={me.team_quota_auto_retry !== false} onCheckedChange={(v) => saveQuotaSetting('team_quota_auto_retry', v)} /></label>
            </div>
          </div>
          <div className={SETTINGS_ROW_DIVIDER_CLASS} />
          <div data-settings-anchor="about" className="grid items-start gap-2 px-4 py-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] sm:gap-6">
            <div className="min-w-0 sm:pt-2">
              <label htmlFor="team-profile-about" className={SETTINGS_ROW_LABEL_CLASS}>{t('profile.about')}</label>
              <p className={cn(SETTINGS_ROW_HINT_CLASS, 'mt-1')}>{t('profile.aboutHint')}</p>
            </div>
            <div className="min-w-0">
              <Textarea id="team-profile-about" rows={5} value={desc} placeholder={t('profile.aboutPlaceholder')}
                error={tooLong} aria-invalid={tooLong} onChange={setDesc} onBlur={saveDesc} />
              <div className={cn('mt-1 text-right text-12', tooLong ? 'text-[var(--error-fg)]' : 'text-[var(--text-tertiary)]')} aria-live="polite">
                {desc.length}/{MAX_DESCRIPTION}
              </div>
              {tooLong && (
                <p className="mt-1 text-12 text-[var(--error-fg)]">{t('profile.tooLong', { max: MAX_DESCRIPTION, count: desc.length })}</p>
              )}
            </div>
          </div>
          <div className={SETTINGS_ROW_DIVIDER_CLASS} />
          <div data-settings-anchor="timezone" className="grid items-start gap-2 px-4 py-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] sm:gap-6">
            <div className="min-w-0 sm:pt-2">
              <div className={SETTINGS_ROW_LABEL_CLASS}>{t('profile.timezone')}</div>
              <p className={cn(SETTINGS_ROW_HINT_CLASS, 'mt-1')}>{t('profile.timezoneHint')}</p>
            </div>
            <div className="min-w-0">
              <OptionsPicker ariaLabel={t('profile.timezone')} width="w-80" align="end" selected={[tz]}
                options={[{ value: '', label: systemLabel, trailing: <span className="shrink-0 text-xs text-[var(--text-tertiary)]">{timezoneOffset(system)}</span> }, ...zones]}
                onSelect={(next) => next !== tz && void save({ timezone: next })}
                trigger={<FieldButton icon={<Globe size={14} />} label={tz ? timezoneCity(ta, tz) : systemLabel}
                  trailing={timezoneOffset(tz || system)} />} />
            </div>
          </div>
        </div>
      </SettingsSection>
    </SettingsTab>
  );
}
