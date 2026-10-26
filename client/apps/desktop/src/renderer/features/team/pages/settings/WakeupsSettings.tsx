/**
 * 设置·唤醒（照 Multica settings/components/wakeups-tab）：系统规则「子任务结束时唤醒负责人」的空间默认开关与默认指令。
 * 存在团队空间 settings 里：`system_wakeup_child_done`（只有显式 false 才关）、`system_wakeup_child_done_instruction`。
 * 任务上单独改过的不受影响。owner/admin 可改，其他人只读。开关立即生效；默认指令手动保存，取消 / 保存在小节标题行右侧。
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/lib/toast';
import { SETTINGS_CARD_CLASS, SETTINGS_SECTION_TITLE_CLASS } from '@/components/settings/settingsRowClasses';
import { cn } from '@/lib/utils';

import { teamApi } from '../../api';
import { useTeamSpaceId } from '../../nav';
import { useSpace } from '../../spaces/useSpace';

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
    <div className="flex flex-col gap-4">
      <p className="-mt-2 text-13 text-[var(--text-secondary)]">{t('settings.description')}</p>
      <div className={cn(SETTINGS_CARD_CLASS, 'flex items-center gap-4 p-4')}>
        <div className="min-w-0 flex-1">
          <div className="text-13 font-medium">{t('settings.child_done')}</div>
          <div className="mt-0.5 text-12 text-muted-foreground">{t('settings.child_done_hint')}</div>
        </div>
        <Switch
          checked={settings[ON] !== false}
          disabled={!space || !canEdit}
          aria-label={t('settings.child_done')}
          // null 删掉这个键 = 回到默认开启
          onCheckedChange={(checked) => void patch({ [ON]: checked ? null : false })}
        />
      </div>
      {/* 默认指令要手动保存：取消 / 保存放在小节标题行右侧（同「通用」的空间信息） */}
      <section className="flex flex-col gap-3">
        <div className="flex min-h-8 items-center gap-2">
          <h3 className={cn(SETTINGS_SECTION_TITLE_CLASS, 'flex-1')}>{t('settings.instruction')}</h3>
          {canEdit && (
            <>
              <Button size="sm" variant="secondary" disabled={!dirty} onClick={() => setDraft(saved)}>
                {t('settings.cancel')}
              </Button>
              <Button size="sm" variant="cta" disabled={!dirty}
                onClick={() => void patch({ [INSTRUCTION]: draft.trim() || null })}>
                {t('settings.save')}
              </Button>
            </>
          )}
        </div>
        <div className={cn(SETTINGS_CARD_CLASS, 'p-4')}>
          <Textarea
            aria-label={t('settings.instruction')}
            rows={5}
            value={draft}
            disabled={!space || !canEdit}
            placeholder={t('settings.instruction_placeholder')}
            onChange={setDraft}
          />
        </div>
      </section>
    </div>
  );
}
