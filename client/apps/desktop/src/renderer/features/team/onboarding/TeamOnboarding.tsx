/**
 * 新建团队空间（照 Multica 新建工作区：建工作区的同时建好 Mika、进入和它的对话）：所有人在切换器里点「新建团队空间」、
 * 或所在空间没了又从没进过 Team 时，进这个整页，路由 `#/team-onboarding`，不挂 Team 导航。
 *
 * 一页填完、点一次「创建」：建空间（页签：空白空间 / 从模板创建）→ 装模板（从模板创建时）→ 启用团队助手 Amadeus
 * （默认开，选引擎、模型、思考强度）→ 开着进和 Amadeus 的对话，关掉进任务页（之后右下角浮动对话的「启用」条里还能启用）。
 *
 * - 空间建好后后面哪步失败（模板没装上、Amadeus 没启用上），空间字段和页签锁住、写明空间已建好，
 *   可以「重试」只补没做完的，或「进入团队空间」到此为止；空间建好后就不能取消了
 * - 取消回到进来前的页面（入口用路由 state 的 `back` 带过来，没带就回 Solo）
 * - 创建完成、进入团队空间、取消都调 completeOnboarding 按人记在服务端（照 Multica onboarded_at）
 */
import { Check } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';

import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { WindowControls } from '@/components/title-bar/WindowControls';
import { Button } from '@/components/ui/button';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Switch } from '@/components/ui/switch';
import { useAuth } from '@/contexts/AuthContext';
import { cn } from '@/lib/utils';

import { decodeTeamError } from '../api';
import { LoadFailed } from '../components/LoadStates';
import { EngineModelFields, Field, FormSection } from '../employees/EmployeeForm';
import { employeeApi, type Engine } from '../employees/types';
import { saveMode, teamMode } from '../modeStore';
import { teamPath } from '../nav';
import { teamQueryClient } from '../query/client';
import { spaceListOptions } from '../query/queries';
import { SpaceFields, useSpaceDraft } from '../spaces/SpaceFields';
import { templatesApi, useTemplates } from '../templates/model';
import { TemplateCard } from '../templates/TemplateCard';
import type { TeamSpace } from '../useTeamSpaces';
import { finish } from './onboardingCommon';

type Mode = 'blank' | 'template';

interface Runtime {
  engine: Engine;
  model: string;
  effort: string;
}
const NEW_RUNTIME: Runtime = { engine: 'claude', model: '', effort: '' };

function RuntimeFields({ value, disabled, onChange }: { value: Runtime; disabled?: boolean; onChange: (v: Runtime) => void }) {
  return (
    <EngineModelFields
      engine={value.engine}
      model={value.model}
      effort={value.effort}
      disabled={disabled}
      onChange={(p) => onChange({ ...value, ...p })}
    />
  );
}

/** 模板库，点「选这个」选中（再点一次不取消，换一个就点别的） */
function TemplatePicker({ value, disabled, onChange }: { value: string; disabled?: boolean; onChange: (id: string) => void }) {
  const { t } = useTranslation('teamTemplates');
  const { t: ts } = useTranslation('teamSpaces');
  const { templates, loading, loadError, refresh } = useTemplates();
  if (loadError) return <LoadFailed onRetry={refresh} />;
  if (loading) return <p className="text-13 text-[var(--text-secondary)]">{t('loading')}</p>;
  if (!templates.length) return <p className="text-13 text-[var(--text-secondary)]">{t('library.empty')}</p>;
  return (
    <div className="flex flex-col gap-2">
      {templates.map((tpl) => {
        const picked = tpl.id === value;
        return (
          <TemplateCard
            key={tpl.id}
            template={tpl}
            actions={
              <Button size="sm" variant="secondary" aria-pressed={picked} disabled={disabled} onClick={() => onChange(tpl.id)}>
                {picked && <Check size={13} aria-hidden />}
                {picked ? ts('onboarding.picked') : t('install.pick')}
              </Button>
            }
          />
        );
      })}
    </div>
  );
}

export function TeamOnboarding() {
  const { t, i18n } = useTranslation('teamSpaces');
  const { t: tt } = useTranslation('teamTemplates');
  const navigate = useNavigate();
  const back = (useLocation().state as { back?: string } | null)?.back ?? '/cc-agent';
  const { dataOwnerId } = useAuth();
  const draft = useSpaceDraft();
  const [mode, setMode] = useState<Mode>('blank');
  /** 这一页建好的团队空间（后面哪步失败时重试不再重复建） */
  const [space, setSpace] = useState<TeamSpace | null>(null);
  const [installed, setInstalled] = useState(false);
  const [templateId, setTemplateId] = useState('');
  const [templateRuntime, setTemplateRuntime] = useState(NEW_RUNTIME);
  const [amadeusOn, setAmadeusOn] = useState(true);
  const [amadeus, setAmadeus] = useState(NEW_RUNTIME);
  const [failure, setFailure] = useState('');
  const [busy, setBusy] = useState(false);
  const isMac = window.electronAPI?.platform === 'darwin';

  const done = (path: string) => void finish().then(() => navigate(path, { replace: true }));

  const adopt = (created: TeamSpace) => {
    // 先把新空间写进列表缓存：TeamLayout 发现当前空间不在列表里会把人弹回 Solo，等重取回来就晚了
    teamQueryClient.setQueryData(spaceListOptions().queryKey, (prev) =>
      prev?.some((s) => s.id === created.id) ? prev : [...(prev ?? []), created],
    );
    void teamQueryClient.invalidateQueries({ queryKey: spaceListOptions().queryKey });
    saveMode(dataOwnerId, teamMode(created.id));
    setSpace(created);
  };

  const needsInstall = mode === 'template' && !installed;
  const canSubmit =
    !busy &&
    (space !== null || draft.valid) &&
    (!needsInstall || (templateId !== '' && templateRuntime.model !== '')) &&
    (!amadeusOn || amadeus.model !== '');

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setFailure('');
    try {
      let target = space;
      if (!target) {
        target = await draft.create();
        if (!target) return;
        adopt(target);
      }
      if (needsInstall) {
        try {
          await templatesApi.install(templateId, { space_id: target.id, ...templateRuntime, renames: {} });
          setInstalled(true);
        } catch (e) {
          const reason = tt(`errors.${decodeTeamError(e).code}`, { defaultValue: tt('errors.generic') });
          return setFailure(t('onboarding.installFailed', { name: target.name, reason }));
        }
      }
      if (!amadeusOn) return done(teamPath(target.id, 'issues'));
      try {
        const bea = await employeeApi.enableBeatrice(target.id, {
          ...amadeus,
          language: i18n.language.startsWith('zh') ? 'zh' : 'en',
        });
        done(teamPath(target.id, `chat?employee=${encodeURIComponent(bea.id)}`));
      } catch (e) {
        setFailure(t('onboarding.amadeusFailed', { name: target.name, reason: decodeTeamError(e).message }));
      }
    } finally {
      setBusy(false);
    }
  };

  const locked = busy || space !== null;
  const body = (
    <form
      className="flex flex-col"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <h2 className="text-24 font-semibold text-[var(--settings-section-title)]">{t('onboarding.title')}</h2>
      <p className="mt-2 text-13 leading-relaxed text-[var(--text-secondary)]">{t('onboarding.lede')}</p>
      <SegmentedControl<Mode>
        role="tablist"
        aria-label={t('onboarding.modes')}
        className="mt-8 self-start"
        value={mode}
        disabled={locked}
        options={(['blank', 'template'] as Mode[]).map((m) => ({
          value: m,
          label: t(m === 'blank' ? 'onboarding.blank' : 'onboarding.fromTemplate'),
        }))}
        onValueChange={setMode}
      />
      <div className={cn(SETTINGS_CARD_CLASS, 'mt-4 gap-4 p-4')}>
        <SpaceFields draft={draft} disabled={locked} />
      </div>
      {mode === 'template' && (
        <>
          <section className="mt-8 flex flex-col gap-2" aria-label={t('onboarding.templateTitle')}>
            <div>
              <h3 className="text-14 font-medium text-[var(--settings-section-title)]">{t('onboarding.templateTitle')}</h3>
              <p className="text-12 text-[var(--text-secondary)]">{t('onboarding.templateHint')}</p>
            </div>
            <TemplatePicker value={templateId} disabled={busy || installed} onChange={setTemplateId} />
          </section>
          <div className="mt-6">
            <FormSection title={t('onboarding.templateRuntimeTitle')} hint={tt('install.runtimeHint')}>
              <RuntimeFields value={templateRuntime} disabled={busy || installed} onChange={setTemplateRuntime} />
            </FormSection>
          </div>
        </>
      )}
      <div className="mt-8">
        <FormSection title={t('onboarding.amadeus.title')} hint={t('onboarding.amadeus.hint')}>
          <Field label={t('onboarding.amadeus.enable')} hint={t('onboarding.amadeus.enableHint')}>
            <div className="flex sm:justify-end">
              <Switch
                checked={amadeusOn}
                disabled={busy}
                aria-label={t('onboarding.amadeus.enable')}
                onCheckedChange={setAmadeusOn}
              />
            </div>
          </Field>
          {amadeusOn && <RuntimeFields value={amadeus} disabled={busy} onChange={setAmadeus} />}
        </FormSection>
      </div>
      {draft.formError && (
        <p className="mt-4 text-13 text-[var(--error-fg)]" role="alert">
          {draft.formError}
        </p>
      )}
      {failure && (
        <div role="alert" className="mt-6 flex flex-col gap-1 rounded-lg bg-[var(--warning-bg-soft)] px-3.5 py-3 text-13">
          <p className="text-[var(--text-primary)]">{failure}</p>
          <p className="text-12 text-[var(--text-secondary)]">{t('onboarding.failedHint')}</p>
        </div>
      )}
      <div className="mt-10 flex items-center justify-end gap-2">
        {space ? (
          <Button type="button" variant="secondary" size="md" disabled={busy} onClick={() => done(teamPath(space.id, 'issues'))}>
            {t('onboarding.enterSpace')}
          </Button>
        ) : (
          <Button type="button" variant="secondary" size="md" disabled={busy} onClick={() => done(back)}>
            {t('common.cancel')}
          </Button>
        )}
        <Button type="submit" variant="cta" size="md" disabled={!canSubmit} loading={busy}>
          {t(space ? 'onboarding.retry' : 'onboarding.create')}
        </Button>
      </div>
    </form>
  );

  return (
    <div className="relative flex h-screen flex-col bg-content-area text-foreground">
      <div className="h-[46px] shrink-0" style={WINDOW_DRAG_STYLE} />
      {!isMac && (
        <div className="absolute right-0 top-0 z-50 flex h-[46px] items-center pr-2" style={WINDOW_NO_DRAG_STYLE}>
          <WindowControls />
        </div>
      )}
      <main className="min-h-0 flex-1 overflow-auto" aria-label={t('onboarding.label')}>
        <div className="mx-auto flex min-h-full max-w-2xl flex-col justify-center px-6 py-10 pb-[12vh]">{body}</div>
      </main>
    </div>
  );
}
