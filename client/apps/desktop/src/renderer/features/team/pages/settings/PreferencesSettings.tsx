/**
 * 设置·偏好设置（照 Multica preferences-tab）：
 * - 「打开任务」：点任务卡片 / 行时打开详情页还是悬浮预览，Shift+点击打开另一种。存在这台电脑上，所有团队空间共用（issues/peek）。
 * - 「创建任务时显示的字段」：新建任务对话框工具栏上常驻哪些字段，手动创建和数字员工创建各一列；存在这台电脑上、每个团队空间各一份（issues/createFields）。
 * Multica 这页的主题、语言等在 Beatrice 的「应用设置」里，这里只放 Team 自己的。
 */
import { useTranslation } from 'react-i18next';

import {
  SETTINGS_CARD_CLASS,
  SETTINGS_ROW_CLASS,
  SETTINGS_ROW_HINT_CLASS,
  SETTINGS_ROW_LABEL_CLASS,
} from '@/components/settings/settingsRowClasses';
import { SegmentedControl } from '@/components/ui/segmented-control';

import {
  MANUAL_CREATE_FIELDS,
  QUICK_CREATE_FIELDS,
  setCreateFieldVisible,
  useCreateFields,
} from '../../issues/createFields';
import { setIssueOpenMode, useIssueOpenMode, type IssueOpenMode } from '../../issues/peek';
import { useTeamSpaceId } from '../../nav';

const fieldLabelKey = (f: string) => `field.${f === 'due_date' ? 'dueDate' : f === 'start_date' ? 'startDate' : f}`;

/** 新建任务对话框的字段 × 创建方式：勾上的常驻工具栏，没勾的收进「⋯」（有值时照样显示）。数字员工创建只支持三个字段，其余打「—」。 */
function CreateFieldsMatrix() {
  const { t } = useTranslation('teamIssues');
  const spaceId = useTeamSpaceId();
  const fields = useCreateFields(spaceId);
  const manual = t('createFields.manual');
  const quick = t('createFields.quick');
  return (
    <div className="flex flex-col gap-2">
      <div>
        <div className={SETTINGS_ROW_LABEL_CLASS}>{t('createFields.title')}</div>
        <p className={SETTINGS_ROW_HINT_CLASS}>{t('createFields.hint')}</p>
      </div>
      <div className={SETTINGS_CARD_CLASS}>
        <table className="w-full text-13">
          <thead>
            <tr className="border-b border-[var(--settings-theme-card-border)] text-12 text-[var(--text-tertiary)]">
              <th scope="col" className="px-4 py-2 text-left font-medium">{t('createFields.field')}</th>
              <th scope="col" className="w-32 px-4 py-2 text-center font-medium">{quick}</th>
              <th scope="col" className="w-32 px-4 py-2 text-center font-medium">{manual}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--settings-theme-card-border)]">
            {MANUAL_CREATE_FIELDS.map((field) => {
              const label = t(fieldLabelKey(field));
              const quickOk = (QUICK_CREATE_FIELDS as string[]).includes(field);
              return (
                <tr key={field}>
                  <th scope="row" className="px-4 py-2.5 text-left font-normal">{label}</th>
                  <td className="px-4 py-2.5 text-center">
                    {quickOk ? (
                      <input
                        type="checkbox"
                        aria-label={`${label} · ${quick}`}
                        checked={(fields.quick as string[]).includes(field)}
                        onChange={(e) => setCreateFieldVisible(spaceId, 'quick', field, e.target.checked)}
                      />
                    ) : (
                      <span className="text-[var(--text-tertiary)]" title={t('createFields.unsupported')} aria-label={t('createFields.unsupported')}>
                        —
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-2.5 text-center">
                    <input
                      type="checkbox"
                      aria-label={`${label} · ${manual}`}
                      checked={fields.manual.includes(field)}
                      onChange={(e) => setCreateFieldVisible(spaceId, 'manual', field, e.target.checked)}
                    />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function PreferencesSettings() {
  const { t } = useTranslation('teamIssues');
  const mode = useIssueOpenMode();
  return (
    <div className="flex flex-col gap-6">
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
      <CreateFieldsMatrix />
    </div>
  );
}
