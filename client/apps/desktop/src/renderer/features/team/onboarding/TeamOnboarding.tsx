/**
 * 新建团队空间（照 Multica 新建工作区：建工作区的同时建好 Mika、进入和它的对话）：所有人在切换器里点「新建团队空间」、
 * 或所在空间没了又从没进过 Team 时，进这个整页，路由 `#/team-onboarding`，不挂 Team 导航。
 *
 * 外框和应用设置同款（透明侧栏、「← 标题」、胶囊条目、居中的内容列、标题 + 卡片的分节），一页填完：
 * - 左侧栏「从哪开始」：空白空间 + 全公司模板库（多于 5 个时可以搜），单选
 * - 右侧是选中项：身份卡（空白空间的说明，或模板的名称、描述、发布信息）→ 名称（URL、任务前缀按名称生成，收成一行可展开改）
 *   → 团队助手 Amadeus（默认开；下面一套引擎、模型、思考强度，Amadeus 和模板里的员工共用）
 *   → 一句「将创建什么、建好去哪」+「取消 / 创建」
 *   → 选了模板时接着列出模板里的全部内容（和设置·团队模板的详情抽屉同一份 `TemplateDetail`）
 * - 点一次「创建」：建空间 → 装模板（选了模板时）
 *   → 启用 Amadeus（开着时）→ 开着进和 Amadeus 的对话，关掉进任务页（之后右下角浮动对话的「启用」条里还能启用）
 *
 * - 空间建好后后面哪步失败（模板没装上、Amadeus 没启用上），起点和空间字段锁住、底栏写明空间已建好，
 *   可以「重试」只补没做完的，或「进入团队空间」到此为止；空间建好后就不能取消了
 * - 取消 / 左上角返回回到进来前的页面（入口用路由 state 的 `back` 带过来，没带就回 Solo）
 * - 创建完成、进入团队空间、取消都调 completeOnboarding 按人记在服务端（照 Multica onboarded_at）
 */
import { ArrowLeft, LayoutTemplate, Plus, Search } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';

import { Avatar } from '@/components/avatar/Avatar';
import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { SETTINGS_CARD_CLASS, SETTINGS_SECTION_TITLE_CLASS } from '@/components/settings/settingsRowClasses';
import { NAV_ITEM_ACTIVE_CLASS, NAV_ITEM_CLASS, NAV_ITEM_IDLE_CLASS } from '@/components/settings/SettingsSidebarNav';
import { Tip } from '@/components/ui/tooltip';
import { WindowControls } from '@/components/title-bar/WindowControls';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { useAuth } from '@/contexts/AuthContext';
import { cn } from '@/lib/utils';

import { decodeTeamError } from '../api';
import { LoadFailed } from '../components/LoadStates';
import { EngineModelFields } from '../employees/EmployeeForm';
import { employeeApi, type Engine } from '../employees/types';
import { saveMode, teamMode } from '../modeStore';
import { teamPath } from '../nav';
import { SettingsSection } from '../pages/settings/SettingsLayout';
import { teamQueryClient } from '../query/client';
import { spaceListOptions } from '../query/queries';
import { SpaceFields, useSpaceDraft } from '../spaces/SpaceFields';
import { templatesApi, useTemplates, type TeamTemplate } from '../templates/model';
import { HeroCard, TemplateDetail } from '../templates/TemplateDetail';
import type { TeamSpace } from '../useTeamSpaces';
import { finish } from './onboardingCommon';

interface Runtime {
  engine: Engine;
  model: string;
  effort: string;
}
const NEW_RUNTIME: Runtime = { engine: 'claude', model: '', effort: '' };
/** 模板多于这么多个时侧栏出搜索框 */
const SEARCH_FROM = 6;

/** 侧栏「从哪开始」：空白空间 + 模板库，单选；`value` 为空串表示空白空间 */
function StartList({
  templates,
  value,
  disabled,
  onChange,
}: {
  templates: TeamTemplate[];
  value: string;
  disabled: boolean;
  onChange: (id: string) => void;
}) {
  const { t } = useTranslation('teamSpaces');
  const [query, setQuery] = useState('');
  const q = query.trim().toLowerCase();
  const shown = useMemo(
    () =>
      q
        ? templates.filter((tpl) =>
            [tpl.name, tpl.description, tpl.published_by_name, tpl.source_space_name].some((v) => v?.toLowerCase().includes(q)),
          )
        : templates,
    [templates, q],
  );
  // 选中的行不再叠 hover 底，否则悬停时反色胶囊会被盖掉
  const item = (selected: boolean) =>
    cn(NAV_ITEM_CLASS, 'w-full shrink-0 text-left disabled:cursor-default disabled:opacity-40', selected ? NAV_ITEM_ACTIVE_CLASS : NAV_ITEM_IDLE_CLASS);
  const icon = (selected: boolean) => cn('shrink-0', selected ? 'text-sidebar-item-active-foreground' : 'text-[var(--settings-menu-text)]');
  return (
    <>
      {templates.length >= SEARCH_FROM && (
        <div className="relative mb-1 px-1">
          <Search
            size={15}
            aria-hidden
            className="pointer-events-none absolute left-4 top-1/2 z-[1] -translate-y-1/2 text-[var(--settings-section-sublabel)]"
          />
          <Input
            size="sm"
            surface="ivory"
            inputClassName="pl-9"
            value={query}
            disabled={disabled}
            ariaLabel={t('onboarding.search')}
            placeholder={t('onboarding.search')}
            onChange={setQuery}
          />
        </div>
      )}
      <div role="listbox" aria-label={t('onboarding.startTitle')} className="flex flex-col gap-0.5">
        {!q && (
          <button
            type="button"
            role="option"
            aria-selected={value === ''}
            aria-label={t('onboarding.blank')}
            disabled={disabled && value !== ''}
            onClick={() => onChange('')}
            className={item(value === '')}
          >
            <Plus size={15} strokeWidth={1.8} aria-hidden className={icon(value === '')} />
            <span className="truncate leading-none">{t('onboarding.blank')}</span>
          </button>
        )}
        {shown.map((tpl) => (
          <button
            key={tpl.id}
            type="button"
            role="option"
            aria-selected={value === tpl.id}
            aria-label={tpl.name}
            disabled={disabled && value !== tpl.id}
            onClick={() => onChange(tpl.id)}
            className={item(value === tpl.id)}
          >
            <LayoutTemplate size={15} strokeWidth={1.8} aria-hidden className={icon(value === tpl.id)} />
            <span className="truncate leading-none">{tpl.name}</span>
          </button>
        ))}
        {q && shown.length === 0 && <p className="px-3 py-6 text-center text-12 text-[var(--text-tertiary)]">{t('onboarding.noMatch')}</p>}
      </div>
    </>
  );
}

export function TeamOnboarding() {
  const { t, i18n } = useTranslation('teamSpaces');
  const { t: tt } = useTranslation('teamTemplates');
  const navigate = useNavigate();
  const back = (useLocation().state as { back?: string } | null)?.back ?? '/cc-agent';
  const { dataOwnerId } = useAuth();
  const draft = useSpaceDraft();
  const { templates, loading, loadError, refresh } = useTemplates();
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
  const template = templates.find((tpl) => tpl.id === templateId) ?? null;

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
  const canSubmit = !busy && (space !== null || draft.valid) && (!needsRuntime || runtime.model !== '');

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
          const reason = tt(`errors.${decodeTeamError(e).code}`, { defaultValue: tt('errors.generic') });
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
        setFailure(t('onboarding.amadeusFailed', { name: target.name, reason: decodeTeamError(e).message }));
      }
    } finally {
      setBusy(false);
    }
  };

  const locked = busy || space !== null;
  const leave = () => (space ? done(teamPath(space.id, 'issues')) : done(back));
  const employeeCount = (amadeusOn ? 1 : 0) + (template?.summary?.employees ?? 0);
  const name = draft.name.trim() || space?.name || '';
  const summary = [
    name || t('onboarding.unnamed'),
    employeeCount ? t('onboarding.summaryEmployees', { count: employeeCount }) : t('onboarding.summaryNoEmployees'),
    template && t('onboarding.summaryTemplate', { name: template.name }),
    t(amadeusOn ? 'onboarding.destChat' : 'onboarding.destIssues'),
  ].filter(Boolean);

  const form = (
    <>
      {/* 不用 SettingsSection：它按标题给整节起名，会和输入框同名（都叫「名称」） */}
      <div className="flex flex-col gap-3">
        <h3 className={SETTINGS_SECTION_TITLE_CLASS}>{t('create.name')}</h3>
        <div className={cn(SETTINGS_CARD_CLASS, 'gap-4 p-4')}>
          <SpaceFields draft={draft} disabled={locked} hideLabel />
        </div>
      </div>

      <SettingsSection title={t('onboarding.assistant')}>
        <div className={cn(SETTINGS_CARD_CLASS, 'divide-y divide-[var(--settings-theme-card-border)] overflow-hidden')}>
          <div className="flex items-center gap-3 px-4 py-3.5">
            {/* 和服务端启用时写入的默认头像（builtin/amadeus-avatar.webp）是同一张图 */}
            <Avatar kind="employee" name="Amadeus" avatar="preset:steins-gate/kurisu" size="md" />
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="text-14 font-medium text-[var(--text-primary)]">Amadeus</span>
              <span className="text-12 leading-[1.4] text-[var(--text-secondary)]">{t('onboarding.amadeus.hint')}</span>
            </div>
            <Switch checked={amadeusOn} disabled={busy} aria-label={t('onboarding.amadeus.enable')} onCheckedChange={setAmadeusOn} />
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
        {(needsInstall || !amadeusOn) && (
          <p className="text-12 text-[var(--text-tertiary)]">
            {needsInstall
              ? t(amadeusOn ? 'onboarding.runtimeShared' : 'onboarding.runtimeTemplateOnly')
              : t('onboarding.amadeusLater')}
          </p>
        )}
      </SettingsSection>

      <div className="flex flex-col gap-2.5">
        {(draft.formError || failure) && (
          <div role="alert" className="flex flex-col gap-0.5 rounded-lg bg-[var(--warning-bg-soft)] px-3.5 py-2.5 text-13">
            <p className="text-[var(--text-primary)]">{failure || draft.formError}</p>
            {failure && <p className="text-12 text-[var(--text-secondary)]">{t('onboarding.failedHint')}</p>}
          </div>
        )}
        <div className="flex items-center gap-2.5">
          <p className="min-w-0 flex-1 truncate text-12 text-[var(--text-secondary)]" data-testid="onboarding-summary">
            {summary.join(' · ')}
          </p>
          <Button type="button" variant="secondary" size="md" disabled={busy} onClick={leave}>
            {space ? t('onboarding.enterSpace') : t('common.cancel')}
          </Button>
          <Button type="submit" variant="cta" size="md" disabled={!canSubmit} loading={busy}>
            {t(space ? 'onboarding.retry' : 'onboarding.create')}
          </Button>
        </div>
      </div>
    </>
  );

  return (
    <div className="relative flex h-screen flex-col bg-[var(--settings-bg)] text-foreground">
      <div className="absolute inset-x-0 top-0 h-[46px]" style={WINDOW_DRAG_STYLE} />
      {!isMac && (
        <div className="absolute right-0 top-0 z-50 flex h-[46px] items-center pr-2" style={WINDOW_NO_DRAG_STYLE}>
          <WindowControls />
        </div>
      )}
      <main className="flex min-h-0 flex-1 pb-5" aria-label={t('onboarding.label')}>
        {/* 侧栏和应用设置同款：标题栏下留 28px 起排，不画底色和分隔线 */}
        <aside className="flex w-[300px] shrink-0 flex-col gap-2 overflow-y-auto pl-6 pr-4 pt-[74px]">
          <div className="flex items-center gap-2.5 px-3 pb-[18px]">
            <Tip text={t('onboarding.back')} side="bottom">
              <button
                type="button"
                aria-label={t('onboarding.back')}
                disabled={busy}
                onClick={leave}
                style={WINDOW_NO_DRAG_STYLE}
                className="flex h-7 w-7 items-center justify-center rounded-full text-[var(--settings-back-icon)] transition-[color,background-color,transform] duration-150 hover:bg-titlebar-button-hover hover:text-[var(--settings-back-text)] active:scale-[0.98] disabled:opacity-50"
              >
                <ArrowLeft size={20} />
              </button>
            </Tip>
            <h1 className="truncate text-24 font-medium leading-[1.1] text-[var(--settings-back-text)]">{t('onboarding.title')}</h1>
          </div>
          <div className="flex items-baseline justify-between px-3 pb-1 text-12">
            <span className="font-medium text-[var(--settings-section-sublabel)]">{t('onboarding.startTitle')}</span>
            {templates.length > 0 && (
              <span className="text-[var(--text-tertiary)]">{t('onboarding.libraryCount', { count: templates.length })}</span>
            )}
          </div>
          <StartList templates={templates} value={templateId} disabled={locked} onChange={setTemplateId} />
          {loadError ? (
            <LoadFailed onRetry={refresh} />
          ) : (
            loading && <p className="px-3 text-12 text-[var(--text-tertiary)]">{tt('loading')}</p>
          )}
        </aside>

        <form
          className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-y-auto pl-4 pr-6 pt-[46px] [scrollbar-gutter:stable]"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <div className="mx-auto w-full min-w-0 max-w-[920px] px-1 pb-32">
            {template ? (
              <TemplateDetail
                key={template.id}
                template={template}
                contentsTitle={t('onboarding.templateContents')}
                contentsHint={t('onboarding.templateContentsHint')}
              >
                {form}
              </TemplateDetail>
            ) : (
              <div className="flex flex-col gap-6">
                <HeroCard
                  icon={
                    <span className="flex size-12 shrink-0 items-center justify-center rounded-[10px] border-[1.5px] border-dashed border-[var(--border-default)] text-[var(--text-secondary)]">
                      <Plus size={18} aria-hidden />
                    </span>
                  }
                  title={t('onboarding.blank')}
                  description={t('onboarding.blankDetail')}
                />
                {form}
              </div>
            )}
          </div>
        </form>
      </main>
    </div>
  );
}
