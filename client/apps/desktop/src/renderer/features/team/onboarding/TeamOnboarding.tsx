/**
 * 新建团队空间（照 Multica 新建工作区：建工作区的同时建好 Mika、进入和它的对话）：所有人在切换器里点「新建团队空间」、
 * 或所在空间没了又从没进过 Team 时，进这个整页，路由 `#/team-onboarding`，不挂 Team 导航。
 *
 * 左右两栏、一页填完：
 * - 左侧栏「从哪开始」：空白空间 + 全公司模板库（多于 5 个时可以搜），单选
 * - 右侧是选中项：头部（空白空间的说明，或模板的名称、描述、发布信息）→ 名称（URL、任务前缀按名称生成，收成一行可展开改）
 *   → 团队助手 Amadeus（默认开；下面一套引擎、模型、思考强度，Amadeus 和模板里的员工共用）
 *   → 选了模板时接着列出模板里的全部内容（和设置·团队模板的详情抽屉同一份 `TemplateDetail`）
 * - 底栏常驻：一句「将创建什么、建好去哪」+「取消 / 创建」。点一次「创建」：建空间 → 装模板（选了模板时）
 *   → 启用 Amadeus（开着时）→ 开着进和 Amadeus 的对话，关掉进任务页（之后右下角浮动对话的「启用」条里还能启用）
 *
 * - 空间建好后后面哪步失败（模板没装上、Amadeus 没启用上），起点和空间字段锁住、底栏写明空间已建好，
 *   可以「重试」只补没做完的，或「进入团队空间」到此为止；空间建好后就不能取消了
 * - 取消 / 左上角返回回到进来前的页面（入口用路由 state 的 `back` 带过来，没带就回 Solo）
 * - 创建完成、进入团队空间、取消都调 completeOnboarding 按人记在服务端（照 Multica onboarded_at）
 */
import { ArrowLeft, Plus, Search } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';

import { Avatar } from '@/components/avatar/Avatar';
import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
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
import { teamQueryClient } from '../query/client';
import { spaceListOptions } from '../query/queries';
import { SpaceFields, useSpaceDraft } from '../spaces/SpaceFields';
import { templatesApi, useTemplates, type TeamTemplate } from '../templates/model';
import { PICK_INHERIT, PICK_INHERIT_DIM, PICK_SELECTED, TemplateDetail, TemplateRow } from '../templates/TemplateDetail';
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
/** 分区标题 */
const SectionTitle = ({ children }: { children: ReactNode }) => (
  <h3 className="mb-3 flex items-baseline gap-2 text-14 font-semibold text-[var(--text-primary)]">{children}</h3>
);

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
  const rowClass = 'enabled:[&:not([aria-selected=true])]:hover:bg-sidebar-item-hover';
  return (
    <>
      {templates.length >= SEARCH_FROM && (
        <div className="relative mx-3 mb-1.5">
          <Search size={13} aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 z-[1] -translate-y-1/2 text-[var(--text-tertiary)]" />
          <Input
            size="sm"
            inputClassName="pl-7"
            value={query}
            disabled={disabled}
            aria-label={t('onboarding.search')}
            placeholder={t('onboarding.search')}
            onChange={setQuery}
          />
        </div>
      )}
      <div role="listbox" aria-label={t('onboarding.startTitle')} className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-3">
        {!q && (
          <button
            type="button"
            role="option"
            aria-selected={value === ''}
            aria-label={t('onboarding.blank')}
            disabled={disabled && value !== ''}
            onClick={() => onChange('')}
            className={cn(
              'group flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left transition-colors disabled:cursor-default disabled:opacity-40',
              PICK_SELECTED,
              rowClass,
            )}
          >
            <span className="flex size-9 shrink-0 items-center justify-center rounded-[10px] border-[1.5px] border-dashed border-[var(--border-default)] text-[var(--text-secondary)] group-aria-selected:border-current group-aria-selected:text-inherit">
              <Plus size={16} aria-hidden />
            </span>
            <span className="min-w-0 flex-1">
              <span className={cn('block truncate text-13 font-medium text-[var(--text-primary)]', PICK_INHERIT)}>{t('onboarding.blank')}</span>
              <span className={cn('block truncate text-12 text-[var(--text-tertiary)]', PICK_INHERIT_DIM)}>{t('onboarding.blankHint')}</span>
            </span>
          </button>
        )}
        {!q && templates.length > 0 && <div className="mx-2.5 my-1.5 h-px bg-[var(--settings-theme-card-border)]" />}
        {shown.map((tpl) => (
          <TemplateRow
            key={tpl.id}
            template={tpl}
            role="option"
            aria-selected={value === tpl.id}
            disabled={disabled && value !== tpl.id}
            className={rowClass}
            onClick={() => onChange(tpl.id)}
          />
        ))}
        {q && shown.length === 0 && <p className="px-2.5 py-6 text-center text-12 text-[var(--text-tertiary)]">{t('onboarding.noMatch')}</p>}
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
      <section className="pt-7">
        <SectionTitle>{t('create.name')}</SectionTitle>
        <div className="flex flex-col gap-4">
          <SpaceFields draft={draft} disabled={locked} hideLabel />
        </div>
      </section>

      <section className="pt-7" aria-label={t('onboarding.assistant')}>
        <SectionTitle>{t('onboarding.assistant')}</SectionTitle>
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
        <p className="mt-2 text-12 text-[var(--text-tertiary)]">
          {needsInstall
            ? t(amadeusOn ? 'onboarding.runtimeShared' : 'onboarding.runtimeTemplateOnly')
            : amadeusOn
              ? ''
              : t('onboarding.amadeusLater')}
        </p>
      </section>
    </>
  );

  return (
    <div className="relative flex h-screen flex-col bg-content-area text-foreground">
      <div className="absolute inset-x-0 top-0 h-[46px]" style={WINDOW_DRAG_STYLE} />
      {!isMac && (
        <div className="absolute right-0 top-0 z-50 flex h-[46px] items-center pr-2" style={WINDOW_NO_DRAG_STYLE}>
          <WindowControls />
        </div>
      )}
      <main className="flex min-h-0 flex-1" aria-label={t('onboarding.label')}>
        <aside className="flex w-[300px] shrink-0 flex-col border-r border-[var(--settings-theme-card-border)] bg-sidebar pt-[46px]">
          <div className="px-4 pb-3">
            <button
              type="button"
              className="-ml-1 flex items-center gap-1 rounded-md px-1 py-0.5 text-13 text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-50"
              style={WINDOW_NO_DRAG_STYLE}
              disabled={busy}
              onClick={leave}
            >
              <ArrowLeft size={14} aria-hidden />
              {t('onboarding.back')}
            </button>
            <h2 className="mt-2 text-20 font-semibold text-[var(--settings-section-title)]">{t('onboarding.title')}</h2>
            <p className="mt-0.5 text-12 text-[var(--text-secondary)]">{t('onboarding.lede')}</p>
          </div>
          <div className="flex items-baseline justify-between px-4 pb-1.5 pt-3 text-12">
            <span className="font-medium text-[var(--text-secondary)]">{t('onboarding.startTitle')}</span>
            {templates.length > 0 && (
              <span className="text-[var(--text-tertiary)]">{t('onboarding.libraryCount', { count: templates.length })}</span>
            )}
          </div>
          <StartList templates={templates} value={templateId} disabled={locked} onChange={setTemplateId} />
          {loadError ? (
            <div className="px-4 pb-4">
              <LoadFailed onRetry={refresh} />
            </div>
          ) : (
            loading && <p className="px-4 pb-4 text-12 text-[var(--text-tertiary)]">{tt('loading')}</p>
          )}
        </aside>

        <form
          className="flex min-w-0 flex-1 flex-col"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <div className="min-h-0 flex-1 overflow-y-auto pt-[46px]">
            <div className="mx-auto w-full max-w-3xl px-10 pb-10">
              {template ? (
                <TemplateDetail
                  key={template.id}
                  template={template}
                  idPrefix="onboarding-template"
                  contentsTitle={
                    <SectionTitle>
                      {t('onboarding.templateContents')}
                      <span className="text-12 font-normal text-[var(--text-tertiary)]">{t('onboarding.templateContentsHint')}</span>
                    </SectionTitle>
                  }
                >
                  {form}
                </TemplateDetail>
              ) : (
                <>
                  <div className="flex items-start gap-4 border-b border-[var(--settings-theme-card-border)] pb-5">
                    <span className="flex size-12 shrink-0 items-center justify-center rounded-[10px] border-[1.5px] border-dashed border-[var(--border-default)] text-[var(--text-secondary)]">
                      <Plus size={18} aria-hidden />
                    </span>
                    <div>
                      <h2 className="text-20 font-semibold text-[var(--text-primary)]">{t('onboarding.blank')}</h2>
                      <p className="mt-1 text-13 text-[var(--text-secondary)]">{t('onboarding.blankDetail')}</p>
                    </div>
                  </div>
                  {form}
                </>
              )}
            </div>
          </div>

          <footer className="shrink-0 border-t border-[var(--settings-theme-card-border)]">
            <div className="mx-auto flex w-full max-w-3xl flex-col gap-2.5 px-10 py-3">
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
          </footer>
        </form>
      </main>
    </div>
  );
}
