/**
 * 设置·唤醒（照 Multica settings/components/wakeups-tab）：系统规则「子任务结束时唤醒负责人」的空间默认开关与默认指令。
 * 存在团队空间 settings 里：`system_wakeup_child_done`（只有显式 false 才关）、`system_wakeup_child_done_instruction`。
 * 任务上单独改过的不受影响。owner/admin 可改，其他人只读。开关立即生效；默认指令手动保存，取消 / 保存在输入框下面。
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/lib/toast';
import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
import { cn } from '@/lib/utils';

import { teamApi } from '../../api';
import { useTeamSpaceId } from '../../nav';
import { useSpace } from '../../spaces/useSpace';
import { SettingsSection, SettingsTab } from './SettingsLayout';

const ON = 'system_wakeup_child_done';
const INSTRUCTION = 'system_wakeup_child_done_instruction';

export function WakeupsSettings() {
  const { t } = useTranslation('teamWakeups');
  const spaceId = useTeamSpaceId();
  const { space, refresh } = useSpace(spaceId);
  const settings = space?.settings ?? {};
  const saved = typeof settings[INSTRUCTION] === 'string' ? (settings[INSTRUCTION] as string) : '';
  const [draft, setDraft] = useState(saved);
  useEffect(() => setDraft(saved), [saved]);
  const canEdit = space?.role === 'owner' || space?.role === 'admin';

  const patch = async (values: Record<string, unknown>) => {
    try {
      await teamApi.patch(`/team/v1/spaces/${encodeURIComponent(spaceId)}`, { settings: values });
      refresh();
    } catch {
      toast.error(t('settings.save_error'));
    }
  };

  const dirty = draft.trim() !== saved.trim();

  return (
    <SettingsTab description={t('settings.description')}>
      <SettingsSection title={t('settings.child_done')} description={t('settings.child_done_hint')}>
        <div className={cn(SETTINGS_CARD_CLASS, 'divide-y divide-[var(--settings-theme-card-border)]')}>
          <div className="flex items-center gap-4 px-4 py-3">
            <div className="min-w-0 flex-1 text-13 font-medium">{t('settings.enabled')}</div>
            <Switch
              checked={settings[ON] !== false}
              disabled={!space || !canEdit}
              aria-label={t('settings.child_done')}
              // null 删掉这个键 = 回到默认开启
              onCheckedChange={(checked) => void patch({ [ON]: checked ? null : false })}
            />
          </div>
          {/* 默认指令要手动保存：取消 / 保存在输入框下面，不放标题行 */}
          <div className="flex flex-col gap-2 px-4 py-3">
            <label htmlFor="team-wakeup-instruction" className="text-13 font-medium">{t('settings.instruction')}</label>
            <p className="text-12 leading-5 text-[var(--text-secondary)]">{t('settings.instruction_hint')}</p>
            <Textarea
              id="team-wakeup-instruction"
              rows={5}
              value={draft}
              disabled={!space || !canEdit}
              placeholder={t('settings.instruction_placeholder')}
              onChange={setDraft}
            />
            {canEdit && (
              <div className="flex justify-end gap-2">
                <Button size="sm" variant="secondary" disabled={!dirty} onClick={() => setDraft(saved)}>
                  {t('settings.cancel')}
                </Button>
                <Button size="sm" variant="cta" disabled={!dirty}
                  onClick={() => void patch({ [INSTRUCTION]: draft.trim() || null })}>
                  {t('settings.save')}
                </Button>
              </div>
            )}
          </div>
        </div>
      </SettingsSection>
    </SettingsTab>
  );
}
