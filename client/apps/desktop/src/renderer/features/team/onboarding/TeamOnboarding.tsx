/**
 * Team 首次引导（照 Multica onboarding-flow + steps/*）：还没走过引导（`me.onboarded_at` 为空）、又一个团队空间都没有的人，
 * 在切换器里点「新建团队空间」（或所在空间没了）时进这里，路由 `#/team-onboarding`，整页不挂 Team 导航。
 *
 *   欢迎 → 关于你 → 建团队空间（CreateSpaceDialog）→ 启用团队助手 Beatrice（选引擎）→ 打开和 Beatrice 的对话
 *
 * - 「关于你」照 Multica 问卷（角色单选、打算做什么多选），答案写成一段话存进个人资料的「关于你」（原来是空的才写，不覆盖）
 * - 每一步都能跳过（跳过 = 引导到此为止）；走完或跳过都调 completeOnboarding 按人记在服务端（照 Multica onboarded_at），
 *   之后点「新建团队空间」直接弹建空间的窗口。走到哪一步不记（照 Multica，每次从欢迎开始）
 * - 最后一步照 Multica 的「接运行时 → 建 Mika、打开和它的对话」：我们没有运行时，只选 Beatrice 用哪个引擎（模型取我目录里的默认）；
 *   跳过就进任务页，之后右下角对话里还能启用（Multica 跳过时建一条「装运行时」的引导任务，我们没有运行时要装，不建）
 * - Multica 的「选平台」Beatrice 用不上；勾了「从模板安装」的直接去装模板，引导结束
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { WindowControls } from '@/components/title-bar/WindowControls';
import { Button } from '@/components/ui/button';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { useAuth } from '@/contexts/AuthContext';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { decodeTeamError } from '../api';
import { ENGINE_LABEL, ENGINES, employeeApi, type Engine } from '../employees/types';
import { saveMode, teamMode } from '../modeStore';
import { teamPath } from '../nav';
import { CreateSpaceDialog } from '../pages/CreateSpaceDialog';
import { loadTeamMe, saveTeamMe } from '../useTeamMe';
import { finish, Progress } from './onboardingCommon';

const ROLES = ['engineer', 'product', 'designer', 'founder', 'marketing', 'writer', 'research', 'ops', 'student'] as const;
const USE_CASES = ['ship_code', 'manage_team', 'personal_tasks', 'plan_research', 'write_publish', 'automate_ops', 'evaluate'] as const;

type T = (key: string, opts?: Record<string, unknown>) => string;

/** 问卷答案写成「关于你」：「我的角色：…。我打算用团队模式：…、…。」没答的那半句不写 */
export function aboutYouText(t: T, role: string | null, useCases: string[]): string {
  const roleName = role ? t(`onboarding.role.${role}`) : '';
  const items = useCases.map((u) => t(`onboarding.useCase.${u}`)).join(t('onboarding.listSeparator'));
  if (role && items) return t('onboarding.profileBoth', { role: roleName, items });
  if (role) return t('onboarding.profileRole', { role: roleName });
  return items ? t('onboarding.profileUseCases', { items }) : '';
}

function Chip({ selected, onClick, children }: { selected: boolean; onClick: () => void; children: string }) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onClick}
      className={cn(
        'rounded-full border px-3 py-1.5 text-13 transition-colors',
        selected
          ? 'border-[var(--accent-cta-bg)] bg-[color-mix(in_srgb,var(--accent-cta-bg)_10%,transparent)] text-[var(--text-primary)]'
          : 'border-[var(--border-default)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]',
      )}
    >
      {children}
    </button>
  );
}

export function TeamOnboarding() {
  const { t, i18n } = useTranslation('teamSpaces');
  const navigate = useNavigate();
  const { dataOwnerId, user } = useAuth();
  const [step, setStep] = useState<'welcome' | 'about' | 'space' | 'beatrice'>('welcome');
  /** 引导里建好的团队空间（最后一步在它里面启用 Beatrice） */
  const [spaceId, setSpaceId] = useState<string | null>(null);
  const [engine, setEngine] = useState<Engine>('claude');
  const [enabling, setEnabling] = useState(false);
  const [role, setRole] = useState<string | null>(null);
  const [useCases, setUseCases] = useState<string[]>([]);
  const [creating, setCreating] = useState(false);
  const isMac = window.electronAPI?.platform === 'darwin';

  // 进到建空间这一步就直接弹出建空间的窗口
  useEffect(() => setCreating(step === 'space'), [step]);

  const skip = () => void finish().then(() => navigate('/cc-agent', { replace: true }));
  const saveAbout = () => {
    const text = aboutYouText(t, role, useCases);
    // 「关于你」已经写过就不覆盖（Multica 问卷和资料分开存，这里合成一份时以用户自己写的为准）；按服务端最新的判断，别的设备可能刚写过
    void loadTeamMe(user?.id ?? '', true).then((me) => {
      if (text && me && !me.profile_description) return saveTeamMe({ profile_description: text });
    }).catch(() => undefined);
    setStep('space');
  };
  const enableBeatrice = async () => {
    if (!spaceId) return;
    setEnabling(true);
    try {
      const bea = await employeeApi.enableBeatrice(spaceId, { engine, language: i18n.language.startsWith('zh') ? 'zh' : 'en' });
      await finish();
      navigate(teamPath(spaceId, `chat?employee=${encodeURIComponent(bea.id)}`), { replace: true });
    } catch (e) {
      setEnabling(false);
      toast.error(decodeTeamError(e).message);
    }
  };

  let body;
  if (step === 'welcome') {
    body = (
      <div className="flex flex-col items-center text-center">
        <span className="text-12 uppercase tracking-wider text-[var(--text-secondary)]">{t('onboarding.welcome.eyebrow')}</span>
        <h1 className="mt-3 text-28 font-semibold text-[var(--settings-section-title)] [text-wrap:balance]">{t('onboarding.welcome.title')}</h1>
        <p className="mt-4 max-w-lg text-14 leading-relaxed text-[var(--text-secondary)] [text-wrap:balance]">{t('onboarding.welcome.lede')}</p>
        <div className="mt-10 flex items-center gap-2">
          <Button variant="secondary" size="md" onClick={skip}>
            {t('onboarding.welcome.skip')}
          </Button>
          <Button variant="cta" size="md" onClick={() => setStep('about')}>
            {t('onboarding.welcome.start')}
          </Button>
        </div>
      </div>
    );
  } else if (step === 'about') {
    const answered = Boolean(role) || useCases.length > 0;
    body = (
      <div className="flex flex-col">
        <Progress step="about" />
        <h2 className="mt-2 text-24 font-semibold text-[var(--settings-section-title)]">{t('onboarding.about.title')}</h2>
        <p className="mt-2 text-13 text-[var(--text-secondary)]">{t('onboarding.about.hint')}</p>
        <fieldset className="mt-8">
          <legend className="mb-3 text-13 font-medium">{t('onboarding.about.roleQuestion')}</legend>
          <div className="flex flex-wrap gap-2">
            {ROLES.map((r) => (
              <Chip key={r} selected={role === r} onClick={() => setRole(role === r ? null : r)}>
                {t(`onboarding.role.${r}`)}
              </Chip>
            ))}
          </div>
        </fieldset>
        <fieldset className="mt-8">
          <legend className="mb-3 text-13 font-medium">{t('onboarding.about.useCaseQuestion')}</legend>
          <div className="flex flex-wrap gap-2">
            {USE_CASES.map((u) => (
              <Chip
                key={u}
                selected={useCases.includes(u)}
                onClick={() => setUseCases((cur) => (cur.includes(u) ? cur.filter((x) => x !== u) : [...cur, u]))}
              >
                {t(`onboarding.useCase.${u}`)}
              </Chip>
            ))}
          </div>
        </fieldset>
        <div className="mt-10 flex items-center gap-2">
          <Button variant="secondary" tone="quiet" size="md" onClick={() => setStep('welcome')}>
            {t('onboarding.back')}
          </Button>
          <span className="flex-1" />
          <Button variant="secondary" size="md" onClick={() => setStep('space')}>
            {t('onboarding.skipStep')}
          </Button>
          <Button variant="cta" size="md" disabled={!answered} onClick={saveAbout}>
            {t('onboarding.continue')}
          </Button>
        </div>
      </div>
    );
  } else if (step === 'beatrice' && spaceId) {
    body = (
      <div className="flex flex-col">
        <Progress step="beatrice" />
        <h2 className="mt-2 text-24 font-semibold text-[var(--settings-section-title)]">{t('onboarding.beatrice.title')}</h2>
        <p className="mt-2 text-13 leading-relaxed text-[var(--text-secondary)]">{t('onboarding.beatrice.lede')}</p>
        <div className="mt-8">
          <SegmentedControl<Engine>
            aria-label={t('onboarding.beatrice.engine')}
            value={engine}
            onValueChange={setEngine}
            options={ENGINES.map((e) => ({ value: e, label: ENGINE_LABEL[e] }))}
          />
        </div>
        <div className="mt-10 flex items-center gap-2">
          <span className="flex-1" />
          <Button
            variant="secondary"
            size="md"
            disabled={enabling}
            onClick={() => void finish().then(() => navigate(teamPath(spaceId, 'issues'), { replace: true }))}
          >
            {t('onboarding.skipGuide')}
          </Button>
          <Button variant="cta" size="md" disabled={enabling} onClick={() => void enableBeatrice()}>
            {t('onboarding.beatrice.enable')}
          </Button>
        </div>
      </div>
    );
  } else {
    body = (
      <div className="flex flex-col">
        <Progress step="space" />
        <h2 className="mt-2 text-24 font-semibold text-[var(--settings-section-title)]">{t('onboarding.space.title')}</h2>
        <p className="mt-2 text-13 leading-relaxed text-[var(--text-secondary)]">{t('onboarding.space.lede')}</p>
        <div className="mt-10 flex items-center gap-2">
          <Button variant="secondary" tone="quiet" size="md" onClick={() => setStep('about')}>
            {t('onboarding.back')}
          </Button>
          <span className="flex-1" />
          <Button variant="secondary" size="md" onClick={skip}>
            {t('onboarding.skipGuide')}
          </Button>
          <Button variant="cta" size="md" onClick={() => setCreating(true)}>
            {t('onboarding.space.create')}
          </Button>
        </div>
        <CreateSpaceDialog
          open={creating}
          onOpenChange={setCreating}
          onCreated={(space, fromTemplate) => {
            saveMode(dataOwnerId, teamMode(space.id));
            if (!fromTemplate) {
              setSpaceId(space.id);
              return setStep('beatrice');
            }
            // 从模板装：模板里带着数字员工，引导到此为止
            void finish().then(() => navigate(teamPath(space.id, 'settings?tab=templates&install=pick'), { replace: true }));
          }}
        />
      </div>
    );
  }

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
