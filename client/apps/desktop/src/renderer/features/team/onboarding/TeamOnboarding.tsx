/**
 * 新建团队空间（照 Multica 新建工作区：建工作区的同时建好 Mika、进入和它的对话）：所有人在切换器里点「新建团队空间」、
 * 或所在空间没了又从没进过 Team 时，进这个整页，路由 `#/team-onboarding`，不挂 Team 导航。
 *
 * 一页从上到下：从哪开始（空白空间 / 模板库里的模板，单选卡片）→ 名称（URL、任务前缀按名称生成，收成一行可展开改）
 * → 数字员工（团队助手 Amadeus 开关，默认开；下面一套引擎、模型、思考强度，Amadeus 和模板里的员工共用）。
 * 底栏常驻「取消 / 创建」。点一次「创建」：建空间 → 装模板（选了模板时）→ 启用 Amadeus（开着时）
 * → 开着进和 Amadeus 的对话，关掉进任务页（之后右下角浮动对话的「启用」条里还能启用）。
 *
 * - 空间建好后后面哪步失败（模板没装上、Amadeus 没启用上），起点和空间字段锁住、底栏写明空间已建好，
 *   可以「重试」只补没做完的，或「进入团队空间」到此为止；空间建好后就不能取消了
 * - 取消 / 左上角返回回到进来前的页面（入口用路由 state 的 `back` 带过来，没带就回 Solo）
 * - 创建完成、进入团队空间、取消都调 completeOnboarding 按人记在服务端（照 Multica onboarded_at）
 */
import { ArrowLeft, Check, ChevronDown } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';

import { Avatar } from '@/components/avatar/Avatar';
import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { WindowControls } from '@/components/title-bar/WindowControls';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { useAuth } from '@/contexts/AuthContext';
import { cn } from '@/lib/utils';

import { decodeTeamError } from '../api';
import { LoadFailed } from '../components/LoadStates';
import { EngineModelFields } from '../employees/EmployeeForm';
import { employeeApi, type Engine } from '../employees/types';
import { saveMode, teamMode } from '../modeStore';
import { teamPath } from '../nav';
import { teamQueryClient } from '../query/client';
import { spaceListOptions } from '../query/queries';
import { SpaceFields, useSpaceDraft } from '../spaces/SpaceFields';
import { templatesApi, useTemplates, type TeamTemplate } from '../templates/model';
import { templateCounts } from '../templates/TemplateCard';
import type { TeamSpace } from '../useTeamSpaces';
import { finish } from './onboardingCommon';

interface Runtime {
  engine: Engine;
  model: string;
  effort: string;
}
const NEW_RUNTIME: Runtime = { engine: 'claude', model: '', effort: '' };

/** 「从哪开始」里的一张卡片（单选）：空白空间或某个模板 */
function StartCard({
  title,
  detail,
  checked,
  disabled,
  onSelect,
}: {
  title: string;
  detail: string;
  checked: boolean;
  disabled?: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      aria-label={title}
      disabled={disabled}
      onClick={onSelect}
      className={cn(
        SETTINGS_CARD_CLASS,
        'relative min-h-[76px] gap-1 p-3.5 pr-8 text-left transition-colors',
        'enabled:hover:border-[var(--focus-ring)] disabled:cursor-default',
        checked
          ? 'border-[var(--focus-ring)] ring-1 ring-[var(--focus-ring)]'
          : disabled && 'opacity-50',
      )}
    >
      <span className="truncate text-14 font-medium text-[var(--text-primary)]">{title}</span>
      <span className="line-clamp-2 text-12 text-[var(--text-secondary)]">{detail}</span>
      {checked && (
        <Check
          size={14}
          aria-hidden
          className="absolute right-3 top-3.5 text-[var(--text-primary)]"
        />
      )}
    </button>
  );
}

/** 收起时露出几个模板：加上「空白空间」正好两行 */
const TEMPLATES_SHOWN = 3;

/**
 * 起点：空白空间 + 模板库里的模板，排成一组单选卡片；`value` 为空串表示空白空间。
 * 模板多于 {@link TEMPLATES_SHOWN} 个时只露前几个（选中的那个总在里面），其余收进「全部 N 个模板」，展开后限高、在组内滚动。
 */
function StartPicker({
  value,
  disabled,
  onChange,
}: {
  value: string;
  disabled?: boolean;
  onChange: (id: string) => void;
}) {
  const { t } = useTranslation('teamSpaces');
  const { t: tt } = useTranslation('teamTemplates');
  const { templates, loading, loadError, refresh } = useTemplates();
  const [showAll, setShowAll] = useState(false);
  const folds = templates.length > TEMPLATES_SHOWN;
  let shown = templates;
  if (folds && !showAll) {
    shown = templates.slice(0, TEMPLATES_SHOWN);
    const picked = templates.find((tpl) => tpl.id === value);
    if (picked && !shown.includes(picked)) shown = [...shown.slice(0, -1), picked];
  }
  const detail = (tpl: TeamTemplate) =>
    templateCounts(tpl)
      .map(({ kind, n }) => tt(`count.${kind}`, { count: n }))
      .join(' · ') ||
    tpl.description ||
    '';
  return (
    <section className="flex flex-col gap-2.5">
      <h3 className="text-13 font-medium text-[var(--settings-section-sublabel)]">
        {t('onboarding.startTitle')}
      </h3>
      <div
        role="radiogroup"
        aria-label={t('onboarding.startTitle')}
        className={cn('grid grid-cols-2 gap-2.5', showAll && folds && '-m-px max-h-[18rem] overflow-y-auto p-px')}
      >
        <StartCard
          title={t('onboarding.blank')}
          detail={t('onboarding.blankHint')}
          checked={value === ''}
          disabled={disabled && value !== ''}
          onSelect={() => onChange('')}
        />
        {shown.map((tpl) => (
          <StartCard
            key={tpl.id}
            title={tpl.name}
            detail={detail(tpl)}
            checked={value === tpl.id}
            disabled={disabled && value !== tpl.id}
            onSelect={() => onChange(tpl.id)}
          />
        ))}
      </div>
      {folds && (
        <button
          type="button"
          aria-expanded={showAll}
          className="flex items-center gap-1 self-start text-12 font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          onClick={() => setShowAll((v) => !v)}
        >
          {showAll ? t('onboarding.fewerTemplates') : t('onboarding.allTemplates', { count: templates.length })}
          <ChevronDown size={13} aria-hidden className={cn('transition-transform', showAll && 'rotate-180')} />
        </button>
      )}
      {loadError ? (
        <LoadFailed onRetry={refresh} />
      ) : (
        loading && <p className="text-12 text-[var(--text-tertiary)]">{tt('loading')}</p>
      )}
    </section>
  );
}

export function TeamOnboarding() {
  const { t, i18n } = useTranslation('teamSpaces');
  const { t: tt } = useTranslation('teamTemplates');
  const navigate = useNavigate();
  const back = (useLocation().state as { back?: string } | null)?.back ?? '/cc-agent';
  const { dataOwnerId } = useAuth();
  const draft = useSpaceDraft();
  /** 起点：空串 = 空白空间，否则是选中的模板 id */
  const [templateId, setTemplateId] = useState('');
  /** 这一页建好的团队空间（后面哪步失败时重试不再重复建） */
  const [space, setSpace] = useState<TeamSpace | null>(null);
  const [installed, setInstalled] = useState(false);
  const [amadeusOn, setAmadeusOn] = useState(true);
  /** Amadeus 和模板里的数字员工共用的引擎、模型、思考强度 */
  const [runtime, setRuntime] = useState(NEW_RUNTIME);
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

  const needsInstall = templateId !== '' && !installed;
  const needsRuntime = needsInstall || amadeusOn;
  const canSubmit =
    !busy && (space !== null || draft.valid) && (!needsRuntime || runtime.model !== '');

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
          await templatesApi.install(templateId, { space_id: target.id, ...runtime, renames: {} });
          setInstalled(true);
        } catch (e) {
          const reason = tt(`errors.${decodeTeamError(e).code}`, {
            defaultValue: tt('errors.generic'),
          });
          return setFailure(t('onboarding.installFailed', { name: target.name, reason }));
        }
      }
      if (!amadeusOn) return done(teamPath(target.id, 'issues'));
      try {
        const bea = await employeeApi.enableBeatrice(target.id, {
          ...runtime,
          language: i18n.language.startsWith('zh') ? 'zh' : 'en',
        });
        done(teamPath(target.id, `chat?employee=${encodeURIComponent(bea.id)}`));
      } catch (e) {
        setFailure(
          t('onboarding.amadeusFailed', { name: target.name, reason: decodeTeamError(e).message }),
        );
      }
    } finally {
      setBusy(false);
    }
  };

  const locked = busy || space !== null;
  const leave = () => (space ? done(teamPath(space.id, 'issues')) : done(back));

  return (
    <div className="relative flex h-screen flex-col bg-content-area text-foreground">
      <div className="h-[46px] shrink-0" style={WINDOW_DRAG_STYLE} />
      {!isMac && (
        <div
          className="absolute right-0 top-0 z-50 flex h-[46px] items-center pr-2"
          style={WINDOW_NO_DRAG_STYLE}
        >
          <WindowControls />
        </div>
      )}
      <main className="flex min-h-0 flex-1 flex-col" aria-label={t('onboarding.label')}>
        <form
          className="flex min-h-0 flex-1 flex-col"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <div className="min-h-0 flex-1 overflow-auto">
            <div className="mx-auto flex w-full max-w-xl flex-col gap-8 px-6 pb-10 pt-2">
              <div className="flex flex-col gap-3">
                <button
                  type="button"
                  className="-ml-1 flex items-center gap-1 self-start rounded-md px-1 py-0.5 text-13 text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-50"
                  disabled={busy}
                  onClick={leave}
                >
                  <ArrowLeft size={14} aria-hidden />
                  {t('onboarding.back')}
                </button>
                <div>
                  <h2 className="text-24 font-semibold text-[var(--settings-section-title)]">
                    {t('onboarding.title')}
                  </h2>
                  <p className="mt-1.5 text-13 leading-relaxed text-[var(--text-secondary)]">
                    {t('onboarding.lede')}
                  </p>
                </div>
              </div>

              <StartPicker value={templateId} disabled={locked} onChange={setTemplateId} />

              <div className="flex flex-col gap-4">
                <SpaceFields draft={draft} disabled={locked} />
              </div>

              <section className="flex flex-col gap-2.5" aria-label={t('onboarding.employees')}>
                <h3 className="text-13 font-medium text-[var(--settings-section-sublabel)]">
                  {t('onboarding.employees')}
                </h3>
                <div
                  className={cn(
                    SETTINGS_CARD_CLASS,
                    'divide-y divide-[var(--settings-theme-card-border)] overflow-hidden',
                  )}
                >
                  <div className="flex items-center gap-3 px-4 py-3.5">
                    {/* 和服务端启用时写入的默认头像（builtin/amadeus-avatar.webp）是同一张图 */}
                    <Avatar kind="employee" name="Amadeus" avatar="preset:steins-gate/kurisu" size="md" />
                    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="text-14 font-medium text-[var(--text-primary)]">
                        {t('onboarding.amadeus.title')}
                      </span>
                      <span className="text-12 leading-[1.4] text-[var(--text-secondary)]">
                        {t('onboarding.amadeus.hint')}
                      </span>
                    </div>
                    <Switch
                      checked={amadeusOn}
                      disabled={busy}
                      aria-label={t('onboarding.amadeus.enable')}
                      onCheckedChange={setAmadeusOn}
                    />
                  </div>
                  {needsRuntime && (
                    <EngineModelFields
                      engine={runtime.engine}
                      model={runtime.model}
                      effort={runtime.effort}
                      disabled={busy}
                      onChange={(p) => setRuntime((v) => ({ ...v, ...p }))}
                    />
                  )}
                </div>
                {needsInstall && (
                  <p className="text-12 text-[var(--text-tertiary)]">
                    {t('onboarding.templateRuntimeHint')}
                  </p>
                )}
              </section>
            </div>
          </div>

          <footer className="shrink-0 border-t border-[var(--settings-theme-card-border)]">
            <div className="mx-auto flex w-full max-w-xl flex-col gap-3 px-6 py-3.5">
              {(draft.formError || failure) && (
                <div
                  role="alert"
                  className="flex flex-col gap-1 rounded-lg bg-[var(--warning-bg-soft)] px-3.5 py-2.5 text-13"
                >
                  <p className="text-[var(--text-primary)]">{failure || draft.formError}</p>
                  {failure && (
                    <p className="text-12 text-[var(--text-secondary)]">
                      {t('onboarding.failedHint')}
                    </p>
                  )}
                </div>
              )}
              <div className="flex items-center justify-end gap-2">
                <Button type="button" variant="secondary" size="md" disabled={busy} onClick={leave}>
                  {space ? t('onboarding.enterSpace') : t('common.cancel')}
                </Button>
                <Button type="submit" variant="cta" size="md" disabled={!canSubmit} loading={busy}>
                  {t(space ? 'onboarding.retry' : 'onboarding.create')}
                </Button>
              </div>
            </div>
          </footer>
        </form>
      </main>
    </div>
  );
}
