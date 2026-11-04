/**
 * 把一个团队模板装进团队空间：（没指定模板时先从库里挑）→ 预览要新建的东西，撞名的给建议名、可改 → 选引擎和模型
 * （模型来自 Server 目录，和新建数字员工同一个选择器）→ 安装 → 结果页列出新建的东西、点了跳过去，
 * 并提醒自动化已暂停、数字员工的环境变量要补填。设置·团队模板里用；新建团队空间页的「从模板创建」页签复用这里的模板卡片、运行设置和安装接口。
 */
import { ArrowRight, CircleCheck, Info } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';

import { decodeTeamError } from '../api';
import { LoadFailed } from '../components/LoadStates';
import { EngineModelFields, FormSection } from '../employees/EmployeeForm';
import type { Engine } from '../employees/types';
import { teamPath } from '../nav';
import { Modal } from '../workflows/parts';
import {
  buildRenames,
  finalName,
  KIND_ROUTE,
  normalizeCreated,
  normalizePreview,
  renameProblems,
  templatesApi,
  TEMPLATE_KINDS,
  useTemplates,
  type CreatedItem,
  type PreviewItem,
  type TeamTemplate,
} from './model';
import { TemplateCard } from './TemplateCard';

type Step = 'pick' | 'preview' | 'result';

export function InstallDialog({
  spaceId,
  template,
  open,
  onOpenChange,
}: {
  spaceId: string;
  /** 不给就先从模板库里挑 */
  template: TeamTemplate | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation('teamTemplates');
  const navigate = useNavigate();
  const [picked, setPicked] = useState<TeamTemplate | null>(template);
  const [items, setItems] = useState<PreviewItem[] | null>(null);
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [engine, setEngine] = useState<Engine>('claude');
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState('');
  const [created, setCreated] = useState<CreatedItem[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const tpl = picked ?? template;
  const step: Step = created.length ? 'result' : tpl ? 'preview' : 'pick';

  const fail = (e: unknown) => {
    const err = decodeTeamError(e);
    setError(t(`errors.${err.code}`, { defaultValue: t('errors.generic') }));
  };

  // 选定模板后取预览（换空间、换模板重取）
  useEffect(() => {
    if (!open || !tpl) return;
    let alive = true;
    setItems(null);
    setEdits({});
    setError('');
    templatesApi
      .preview(tpl.id, spaceId)
      .then((res) => alive && setItems(normalizePreview(res?.items)))
      .catch((e) => {
        if (!alive) return;
        setItems([]);
        fail(e);
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, tpl?.id, spaceId]);

  const close = () => {
    setPicked(null);
    setItems(null);
    setEdits({});
    setCreated([]);
    setEngine('claude');
    setModel('');
    setEffort('');
    setError('');
    onOpenChange(false);
  };

  const problems = items ? renameProblems(items, edits) : {};
  const hasProblems = Object.keys(problems).length > 0;

  const install = async () => {
    if (!tpl || !items) return;
    setBusy(true);
    setError('');
    const renames = buildRenames(items, edits);
    try {
      const res = await templatesApi.install(tpl.id, { space_id: spaceId, engine, model, effort, renames });
      const list = normalizeCreated(res?.created, items, renames);
      // 服务端没回 created 也算装好：结果页至少列出预览里的东西（没法跳）
      setCreated(list.length ? list : items.map((i) => ({ kind: i.kind, id: '', name: finalName(i, edits) })));
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const open_ = (item: CreatedItem) => {
    close();
    navigate(teamPath(spaceId, `${KIND_ROUTE[item.kind]}/${encodeURIComponent(item.id)}`));
  };

  const title =
    step === 'result' ? t('install.doneTitle') : tpl ? t('install.title', { name: tpl.name }) : t('install.pickTitle');

  return (
    <Modal open={open} onOpenChange={(next) => !next && !busy && close()} title={title} width={640}>
      {step === 'pick' && <PickStep onPick={setPicked} />}

      {step === 'preview' && (
        <>
          {items === null ? (
            <p className="text-13 text-[var(--text-secondary)]">{t('loading')}</p>
          ) : (
            <section aria-label={t('install.previewTitle')} className="flex flex-col gap-2">
              <h3 className="text-13 font-medium text-[var(--text-primary)]">{t('install.previewTitle')}</h3>
              <p className="text-12 text-[var(--text-secondary)]">{t('install.previewHint')}</p>
              <ul className="flex flex-col divide-y divide-[var(--settings-theme-card-border)] rounded-lg border border-[var(--settings-theme-card-border)]">
                {TEMPLATE_KINDS.flatMap((kind) => items.filter((i) => i.kind === kind)).map((item) => (
                  <PreviewRow
                    key={item.key}
                    item={item}
                    value={finalName(item, edits)}
                    problem={problems[item.key]}
                    onChange={(v) => setEdits((e) => ({ ...e, [item.key]: v }))}
                  />
                ))}
              </ul>
            </section>
          )}
          <FormSection title={t('install.runtimeTitle')} hint={t('install.runtimeHint')}>
            <EngineModelFields
              engine={engine}
              model={model}
              effort={effort}
              disabled={busy}
              onChange={(p) => {
                if (p.engine) setEngine(p.engine);
                if (p.model !== undefined) setModel(p.model);
                if (p.effort !== undefined) setEffort(p.effort);
              }}
            />
          </FormSection>
          <div className="flex flex-wrap items-center justify-end gap-2">
            {error && <span role="alert" className="mr-auto text-13 text-[var(--error-fg)]">{error}</span>}
            {!error && hasProblems && <span className="mr-auto text-12 text-[var(--error-fg)]">{t('install.fixNames')}</span>}
            {!template && (
              <Button variant="secondary" onClick={() => setPicked(null)} disabled={busy}>
                {t('install.back')}
              </Button>
            )}
            <Button variant="secondary" onClick={close} disabled={busy}>
              {t('cancel')}
            </Button>
            <Button variant="cta" onClick={() => void install()} disabled={!items?.length || hasProblems || !model || busy} loading={busy}>
              {t('install.submit')}
            </Button>
          </div>
        </>
      )}

      {step === 'result' && (
        <>
          <p className="flex items-center gap-1.5 text-13 text-[var(--text-primary)]">
            <CircleCheck size={15} aria-hidden className="text-[var(--text-secondary)]" />
            {t('install.doneHint', { count: created.length })}
          </p>
          <ul className="flex flex-col divide-y divide-[var(--settings-theme-card-border)] rounded-lg border border-[var(--settings-theme-card-border)]">
            {created.map((item, i) => (
              <li key={`${item.kind}:${item.id || i}`} className="flex items-center gap-3 px-3 py-2 text-13">
                <span className="w-20 shrink-0 text-12 text-[var(--text-tertiary)]">{t(`kinds.${item.kind}`)}</span>
                <span className="min-w-0 flex-1 truncate">{item.name}</span>
                {item.id && (
                  <Button size="sm" variant="secondary" tone="quiet" aria-label={t('install.openItem', { name: item.name })} onClick={() => open_(item)}>
                    {t('install.open')}
                    <ArrowRight size={13} aria-hidden />
                  </Button>
                )}
              </li>
            ))}
          </ul>
          {(created.some((c) => c.kind === 'autopilot') || created.some((c) => c.kind === 'employee')) && (
            <div className="flex flex-col gap-1 rounded-lg bg-[var(--warning-bg-soft)] px-3.5 py-3 text-13 text-[var(--text-primary)]">
              {created.some((c) => c.kind === 'autopilot') && (
                <p className="flex gap-1.5"><Info size={14} aria-hidden className="mt-0.5 shrink-0 text-[var(--warning-fg)]" />{t('install.autopilotsPaused')}</p>
              )}
              {created.some((c) => c.kind === 'employee') && (
                <p className="flex gap-1.5"><Info size={14} aria-hidden className="mt-0.5 shrink-0 text-[var(--warning-fg)]" />{t('install.fillEnv')}</p>
              )}
            </div>
          )}
          <div className="flex justify-end">
            <Button variant="cta" onClick={close}>
              {t('install.finish')}
            </Button>
          </div>
        </>
      )}
    </Modal>
  );
}

function PreviewRow({
  item,
  value,
  problem,
  onChange,
}: {
  item: PreviewItem;
  value: string;
  problem?: string;
  onChange: (v: string) => void;
}) {
  const { t } = useTranslation('teamTemplates');
  return (
    <li data-testid="template-preview-row" className="flex flex-col gap-1.5 px-3 py-2 text-13">
      <div className="flex items-center gap-3">
        <span className="w-20 shrink-0 text-12 text-[var(--text-tertiary)]">{t(`kinds.${item.kind}`)}</span>
        <span className={cn('min-w-0 flex-1 truncate', item.conflict && 'text-[var(--text-secondary)]')}>{item.name}</span>
        {item.conflict && <span className="shrink-0 text-12 text-[var(--warning-fg)]">{t('install.conflict')}</span>}
      </div>
      {item.conflict && (
        <div className="flex flex-col gap-1 pl-[92px]">
          <Input
            aria-label={t('install.renameLabel', { name: item.name })}
            value={value}
            maxLength={128}
            onChange={onChange}
          />
          {problem && <span className="text-12 text-[var(--error-fg)]">{t(`install.problem.${problem}`)}</span>}
        </div>
      )}
    </li>
  );
}

function PickStep({ onPick }: { onPick: (tpl: TeamTemplate) => void }) {
  const { t } = useTranslation('teamTemplates');
  const { templates, loading, loadError, refresh } = useTemplates();
  if (loadError) return <LoadFailed onRetry={refresh} />;
  if (loading) return <p className="text-13 text-[var(--text-secondary)]">{t('loading')}</p>;
  if (!templates.length) return <p className="text-13 text-[var(--text-secondary)]">{t('library.empty')}</p>;
  return (
    <div className="flex flex-col gap-2">
      {templates.map((tpl) => (
        <TemplateCard
          key={tpl.id}
          template={tpl}
          actions={
            <Button size="sm" variant="secondary" onClick={() => onPick(tpl)}>
              {t('install.pick')}
            </Button>
          }
        />
      ))}
    </div>
  );
}
