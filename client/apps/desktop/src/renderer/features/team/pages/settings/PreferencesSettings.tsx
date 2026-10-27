/**
 * 设置·偏好设置（照 Multica preferences-tab「打开任务」）：点任务卡片 / 行时打开详情页还是悬浮预览，Shift+点击打开另一种。
 * 存在这台电脑上，所有团队空间共用（issues/peek）。Multica 这页的主题、语言等在 Beatrice 的「应用设置」里，这里只放 Team 自己的。
 */
import { useTranslation } from 'react-i18next';

import {
  SETTINGS_CARD_CLASS,
  SETTINGS_ROW_CLASS,
  SETTINGS_ROW_HINT_CLASS,
  SETTINGS_ROW_LABEL_CLASS,
} from '@/components/settings/settingsRowClasses';
import { SegmentedControl } from '@/components/ui/segmented-control';

import { setIssueOpenMode, useIssueOpenMode, type IssueOpenMode } from '../../issues/peek';

export function PreferencesSettings() {
  const { t } = useTranslation('teamIssues');
  const mode = useIssueOpenMode();
  return (
    <div className={SETTINGS_CARD_CLASS}>
      <div className={SETTINGS_ROW_CLASS}>
        <div className="min-w-0">
          <div className={SETTINGS_ROW_LABEL_CLASS}>{t('peek.openMode')}</div>
          <p className={SETTINGS_ROW_HINT_CLASS}>{t('peek.openModeHint')}</p>
        </div>
        <SegmentedControl<IssueOpenMode>
          aria-label={t('peek.openMode')}
          value={mode}
          onValueChange={setIssueOpenMode}
          options={[
            { value: 'page', label: t('peek.page') },
            { value: 'peek', label: t('peek.peek') },
          ]}
        />
      </div>
    </div>
  );
}
