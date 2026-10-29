/**
 * 一条检查的编辑行：命令型（名称、在哪个项目里跑、命令、超时）或人工型（只有名称，等人确认）。
 * 新建目标的完成条件区和详情页「添加 / 编辑检查」共用。
 */
import { useTranslation } from 'react-i18next';

import { Input } from '@/components/ui/input';
import { SelectField } from '@/components/ui/select';

import { useIssueCatalog } from '../issues/catalog';
import type { CheckDraft } from './model';

export function CheckDraftRow({ draft, onChange, lockKind = false }: { draft: CheckDraft; onChange: (patch: Partial<CheckDraft>) => void; lockKind?: boolean }) {
  const { t } = useTranslation('teamGoals');
  const catalog = useIssueCatalog();
  return (
    <div className="min-w-0 flex-1 space-y-1.5" role="group" aria-label={t('check.row')}>
      <div className="flex items-center gap-1.5">
        {!lockKind && (
          <SelectField
            size="sm"
            className="w-[110px] shrink-0"
            ariaLabel={t('check.kind')}
            value={draft.kind}
            onValueChange={(kind) => onChange({ kind })}
            options={[
              { value: 'command', label: t('check.kindCommand') },
              { value: 'manual', label: t('check.kindManual') },
            ]}
          />
        )}
        <Input value={draft.name} onChange={(name) => onChange({ name })} size="sm" className="min-w-0 flex-1" ariaLabel={t('check.name')} placeholder={t('check.namePlaceholder')} />
      </div>
      {draft.kind === 'command' && (
        <>
          <div className="flex items-center gap-1.5">
            <SelectField
              size="sm"
              className="min-w-0 flex-1"
              ariaLabel={t('check.project')}
              value={draft.projectId}
              onValueChange={(projectId) => onChange({ projectId })}
              placeholder={t('check.projectPlaceholder')}
              options={catalog.projects.map((p) => ({ value: p.id, label: p.title }))}
            />
            <Input value={draft.timeout} onChange={(timeout) => onChange({ timeout })} size="sm" type="number" min={1} className="w-28 shrink-0" ariaLabel={t('check.timeout')} placeholder={t('check.timeoutPlaceholder')} />
          </div>
          <Input value={draft.command} onChange={(command) => onChange({ command })} size="sm" mono ariaLabel={t('check.command')} placeholder="pytest tests/auth" />
        </>
      )}
      {draft.kind === 'manual' && <p className="text-xs text-muted-foreground">{t('check.manualHint')}</p>}
    </div>
  );
}
