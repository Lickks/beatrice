/**
 * 新建数字员工（照 Multica create-agent 页）：先选起点（从空白开始 / 让 AI 起草，后者标「推荐」、描边加浅底），
 * 两条路最后都落到同一张分区表单，人改完再创建；底栏固定、垫卡片底色，主按钮实心在最右，按不了时旁边写还缺什么。
 * 名称重名（输入时比对，或服务端仍报重名）时名称框标红、按不了创建，服务端报重名还会滚回名称框并聚焦；
 * 底栏只放中文报错，服务端原文放在 title 里。
 * 一打开就随机定一个预设头像，表单里预览的就是建好后的头像。
 * 首次引导的第 3 步（`?onboarding`）：顶上一条引导进度，建好后去任务页派第一条任务给它。
 */
import { ArrowLeft, ChevronRight, FilePlus2, Sparkles } from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';

import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/input';
import { cn } from '@/lib/utils';

import { teamApi } from '../api';
import { TeamPage } from '../components/TeamPage';
import { randomAvatar } from '../employees/EmployeeAvatar';
import {
  EmployeeForm,
  EngineSwitch,
  FIELD_CLASS,
  FormSection,
  Field,
  employeeError,
  isNameTaken,
  type EmployeeError,
} from '../employees/EmployeeForm';
import { EMPTY_DRAFT, draftPayload, employeeApi, type EmployeeDraft, type Engine } from '../employees/types';
import { sameName, useNameTaken, useSpaceMembers } from '../employees/useEmployees';
import { teamPath, useTeamSpaceId } from '../nav';
import { ONBOARDING_PARAM, OnboardingStrip } from '../onboarding/OnboardingStrip';

type Step = 'choose' | 'ai' | 'form';

export function CreateEmployeePage() {
  const { t } = useTranslation('teamEmployees');
  const spaceId = useTeamSpaceId();
  const navigate = useNavigate();
  const members = useSpaceMembers(spaceId);
  const [step, setStep] = useState<Step>('choose');
  const [draft, setDraft] = useState<EmployeeDraft>(() => ({ ...EMPTY_DRAFT, avatar: randomAvatar() }));
  const [idea, setIdea] = useState('');
  const [ideaEngine, setIdeaEngine] = useState<Engine>('claude');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<EmployeeError | null>(null);
  /** 服务端说重名的那个名字（本地列表里看不到的员工也可能撞名） */
  const [serverTaken, setServerTaken] = useState('');
  const nameRef = useRef<HTMLInputElement>(null);
  const nameTaken = useNameTaken(spaceId, draft.name) || (!!serverTaken && sameName(serverTaken, draft.name));
  const fail = (e: unknown) => setError(employeeError(t, e));

  // 从小队详情的「新建数字员工」进来时带 ?squad=：建好直接入队并回到小队（照 Multica Create Agent）
  const search = new URLSearchParams(useLocation().search);
  const squadId = search.get('squad');
  const onboarding = search.has(ONBOARDING_PARAM);
  const back = () => navigate(teamPath(spaceId, squadId ? `squads/${squadId}` : 'employees'));
  const patch = (p: Partial<EmployeeDraft>) => setDraft((d) => ({ ...d, ...p }));
  const go = (next: Step) => {
    setError(null);
    setStep(next);
  };

  const generate = async () => {
    setBusy(true);
    setError(null);
    try {
      const out = await employeeApi.draft(spaceId, idea.trim(), ideaEngine);
      setDraft((d) => ({
        ...EMPTY_DRAFT,
        avatar: d.avatar,
        skill_ids: d.skill_ids,
        name: out.name,
        description: out.description,
        instructions: out.instructions,
        starters: out.starters ?? [],
        engine: ideaEngine,
      }));
      setStep('form');
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const saved = await employeeApi.create(spaceId, draftPayload(draft));
      if (squadId) {
        await teamApi
          .post(`/team/v1/squads/${encodeURIComponent(squadId)}/members`, { member_type: 'employee', member_id: saved.id, role: '' })
          .catch(() => {});
        navigate(teamPath(spaceId, `squads/${squadId}`), { replace: true });
        return;
      }
      if (onboarding) return navigate(teamPath(spaceId, `issues?${ONBOARDING_PARAM}&assignee=${encodeURIComponent(saved.id)}`), { replace: true });
      navigate(teamPath(spaceId, `employees/${saved.id}`), { replace: true });
    } catch (e) {
      setBusy(false);
      if (!isNameTaken(e)) return fail(e);
      setServerTaken(draft.name.trim());
      nameRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      nameRef.current?.focus({ preventScroll: true });
    }
  };

  const missingName = !draft.name.trim();
  const blocked = step === 'form' && (missingName || nameTaken);

  return (
    <TeamPage
      title={
        <span className="flex min-w-0 items-center gap-2">
          <Button variant="secondary" tone="quiet" size="xs" aria-label={t('detail.back')} onClick={back}>
            <ArrowLeft size={14} />
          </Button>
          <span className="truncate">{t('create.title')}</span>
        </span>
      }
    >
      <div className="flex h-full flex-col">
        {onboarding && <OnboardingStrip step="employee" onSkip={() => navigate(teamPath(spaceId, 'employees?new'), { replace: true })} />}
        <div className="min-h-0 flex-1 overflow-auto">
          {step === 'choose' && (
            <div className="mx-auto flex min-h-full max-w-3xl flex-col items-center justify-center px-6 py-10 pb-[12vh] text-center">
              <span className="text-12 uppercase tracking-wider text-[var(--text-secondary)]">{t('create.title')}</span>
              <h2 className="mt-2 text-28 font-semibold text-[var(--settings-section-title)]">{t('create.chooseTitle')}</h2>
              <p className="mt-3 max-w-lg text-14 leading-relaxed text-[var(--text-secondary)] [text-wrap:balance]">{t('create.chooseHint')}</p>
              <div className="mt-10 grid w-full gap-4 sm:grid-cols-2">
                <ChoiceCard icon={<FilePlus2 size={18} />} title={t('create.blank')} body={t('create.blankHint')} onClick={() => go('form')} />
                <ChoiceCard
                  icon={<Sparkles size={18} />}
                  title={t('create.ai')}
                  body={t('create.aiHint')}
                  badge={t('create.recommended')}
                  featured
                  onClick={() => go('ai')}
                />
              </div>
            </div>
          )}
          {step === 'ai' && (
            <div className="mx-auto flex max-w-3xl flex-col gap-6 px-6 py-6">
              <FormSection title={t('create.ai')} hint={t('create.aiHint')}>
                <Field label={t('create.aiDescribe')} stack>
                  <Textarea
                    value={idea}
                    onChange={setIdea}
                    rows={5}
                    aria-label={t('create.aiDescribe')}
                    placeholder={t('create.aiPlaceholder')}
                    maxLength={2000}
                    className={FIELD_CLASS}
                  />
                </Field>
                <Field label={t('form.engine')}>
                  <EngineSwitch value={ideaEngine} onChange={setIdeaEngine} />
                </Field>
              </FormSection>
            </div>
          )}
          {step === 'form' && (
            <div className="mx-auto max-w-3xl px-6 py-6">
              <EmployeeForm spaceId={spaceId} value={draft} members={members} nameTaken={nameTaken} nameRef={nameRef} onChange={patch} />
            </div>
          )}
        </div>
        {step !== 'choose' && (
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)] px-6 py-3">
            <Button variant="secondary" size="md" compact className="mr-auto" onClick={() => go('choose')} disabled={busy}>
              {t('create.back')}
            </Button>
            {error && (
              <p role="alert" className="min-w-0 flex-1 truncate text-right text-sm text-[var(--error-fg)]" title={error.raw}>
                {error.text}
              </p>
            )}
            {!error && blocked && (
              <span className={cn('text-12', nameTaken && !missingName ? 'text-[var(--error-fg)]' : 'text-[var(--text-secondary)]')}>
                {missingName ? t('create.needName') : t('create.nameTaken')}
              </span>
            )}
            <Button variant="secondary" size="md" compact onClick={back} disabled={busy}>
              {t('common.cancel')}
            </Button>
            {step === 'ai' ? (
              <Button variant="cta" size="md" compact onClick={() => void generate()} disabled={!idea.trim() || busy} loading={busy}>
                {t('create.generate')}
              </Button>
            ) : (
              <Button variant="cta" size="md" compact onClick={() => void create()} disabled={blocked || busy} loading={busy}>
                {t('create.submit')}
              </Button>
            )}
          </div>
        )}
      </div>
    </TeamPage>
  );
}

function ChoiceCard({
  icon,
  title,
  body,
  badge,
  featured,
  onClick,
}: {
  icon: ReactNode;
  title: string;
  body: string;
  badge?: string;
  /** 推荐的那张：描边加深、垫一层浅底，和另一张一眼分得开 */
  featured?: boolean;
  onClick: () => void;
}) {
  const { t } = useTranslation('teamEmployees');
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        SETTINGS_CARD_CLASS,
        'group relative flex h-full flex-col items-start gap-3 p-6 text-left transition-colors hover:bg-[var(--surface-hover)]',
        featured
          ? 'border-[var(--text-tertiary)] bg-[color-mix(in_srgb,var(--surface-hover)_45%,var(--settings-theme-card-bg))] hover:border-[var(--text-secondary)]'
          : 'hover:border-[var(--text-tertiary)]',
      )}
    >
      {badge && (
        <span className="absolute right-4 top-4 rounded-full bg-[var(--surface-chip)] px-2.5 py-0.5 text-12 font-medium text-[var(--text-primary)]">
          {badge}
        </span>
      )}
      <span className="flex size-11 items-center justify-center rounded-lg bg-[var(--surface-chip)] text-[var(--text-secondary)]">{icon}</span>
      <span className="mt-2 text-18 font-semibold text-[var(--settings-section-title)]">{title}</span>
      <span className="flex-1 text-14 leading-relaxed text-[var(--text-secondary)]">{body}</span>
      <span className="mt-2 flex items-center gap-0.5 text-14 font-medium text-[var(--text-primary)]">
        {t('create.continue')}
        <ChevronRight size={14} className="transition-transform group-hover:translate-x-0.5" />
      </span>
    </button>
  );
}
