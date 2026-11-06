/**
 * 一条判据的编辑行：命令型（名称、在哪个项目里跑、命令、超时、可展开的指标、依赖的不许改文件）
 * 或人工型（只有名称，等人确认）。新建目标和详情页「添加 / 编辑判据」共用。
 */
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Input, Textarea } from '@/components/ui/input';
import { SelectField } from '@/components/ui/select';

import { useIssueCatalog } from '../issues/catalog';
import { COMPARATOR_SIGN, COMPARATORS, type CheckDraft } from './model';

export function CheckDraftRow({ draft, onChange, lockKind = false }: { draft: CheckDraft; onChange: (patch: Partial<CheckDraft>) => void; lockKind?: boolean }) {
  const { t } = useTranslation('teamGoals');
  const catalog = useIssueCatalog();
  const [metricOpen, setMetricOpen] = useState(!!draft.metricPattern);
  const [protectsText, setProtectsText] = useState(draft.protects.join('\n'));
  const setProtects = (text: string) => {
    setProtectsText(text);
    onChange({ protects: text.split(/[,\n]/).map((p) => p.trim()).filter(Boolean) });
  };
  const MetricIcon = metricOpen ? ChevronDown : ChevronRight;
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
          <button type="button" aria-expanded={metricOpen} className="flex items-center gap-0.5 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]" onClick={() => setMetricOpen((v) => !v)}>
            <MetricIcon size={12} aria-hidden />
            {t('verifier.metric')}
          </button>
          {metricOpen && (
            <div className="grid gap-1.5 rounded-md bg-[var(--surface-hover)] p-2 sm:grid-cols-[minmax(0,1fr)_72px_88px_72px]">
              <Input value={draft.metricPattern} onChange={(metricPattern) => onChange({ metricPattern })} size="sm" mono ariaLabel={t('check.metricPattern')} placeholder="coverage: (\\d+)" />
              <SelectField
                size="sm"
                ariaLabel={t('check.metricComparator')}
                value={draft.metricComparator}
                onValueChange={(v) => onChange({ metricComparator: v as CheckDraft['metricComparator'] })}
                options={COMPARATORS.map((c) => ({ value: c, label: COMPARATOR_SIGN[c] }))}
              />
              <Input value={draft.metricTarget} onChange={(metricTarget) => onChange({ metricTarget })} size="sm" type="number" ariaLabel={t('check.metricTarget')} placeholder={t('check.metricTarget')} />
              <Input value={draft.metricUnit} onChange={(metricUnit) => onChange({ metricUnit })} size="sm" ariaLabel={t('check.metricUnit')} placeholder="%" />
            </div>
          )}
          <Textarea value={protectsText} onChange={setProtects} rows={2} aria-label={t('verifier.protects')} placeholder={t('verifier.protectsPlaceholder')} />
        </>
      )}
    </div>
  );
}
