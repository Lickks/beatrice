/**
 * 新建数字员工（照 Multica create-agent 页）：先选起点（从空白开始 / 让 AI 起草，后者标「推荐」、描边加浅底），
 * 两条路最后都落到同一张分区表单，人改完再创建；底栏固定、垫卡片底色，主按钮实心在最右，按不了时旁边写还缺什么。
 * 名称重名（输入时比对，或服务端仍报重名）时名称框标红、按不了创建，服务端报重名还会滚回名称框并聚焦；
 * 底栏只放中文报错，服务端原文放在 title 里。
 * 一打开就随机定一个预设头像，表单里预览的就是建好后的头像。
 * 首次引导的第 3 步（`?onboarding`）：顶上一条引导进度，建好后去任务页派第一条任务给它。
 * 列表和详情里的「复制」带 `?duplicate=<id>` 进来：跳过起点页，表单按原员工预填（名称加「（副本）」，指令、Skills、访问设置照抄，
 * 环境变量和 MCP 配置不抄），人改完再创建；原员工不存在时给 404 页。
 * AI 起草是多轮的（照 Multica Agent Builder）：生成第一版后表单左边多一栏对话，接着聊，AI 每轮只改它认为该改的几项，
 * 表单里手改的内容下一句一起带给它；对话和草稿自动存在 Server（地址带 `?draft=`），没建完就离开，起点页会提示接着做。
 * 手动填的表单随手存在本机（按团队空间 + 用户），切走再回来点「从空白开始」还是刚才填的，创建成功才清掉。
 * 等 AI 回话时可以点「停止」：客户端立刻放弃这一轮（话还回输入框），并告诉 Server 把这一轮作废；等待中显示已用秒数。
 */
import { ArrowLeft, ChevronRight, FilePlus2, Sparkles, Square } from 'lucide-react';
import { useEffect, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';

import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
import { Button } from '@/components/ui/button';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Textarea } from '@/components/ui/input';
import { useAuth } from '@/contexts/AuthContext';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { decodeTeamError, teamApi } from '../api';
import { LoadFailed, SkeletonDetail } from '../components/LoadStates';
import { TeamPage } from '../components/TeamPage';
import { DraftChat } from '../employees/DraftChat';
import { DraftExamples, useElapsedSeconds } from '../employees/DraftExamples';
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
import {
  EMPTY_DRAFT,
  draftOf,
  draftPayload,
  employeeApi,
  type DraftMessage,
  type DraftSession,
  type DraftSessionSummary,
  type EmployeeDraft,
  type Engine,
  type TeamEmployee,
} from '../employees/types';
import { clearManualDraft, loadManualDraft, saveManualDraft } from '../employees/manualDraft';
import { UnfinishedDrafts } from '../employees/UnfinishedDrafts';
import { sameName, useNameTaken, useSpaceMembers } from '../employees/useEmployees';
import { teamPath, useTeamSpaceId } from '../nav';
import { ONBOARDING_PARAM, OnboardingStrip } from '../onboarding/OnboardingStrip';

type Step = 'choose' | 'ai' | 'form';

/** 把还没落盘的表单草稿存到 Server；失败不打扰，下一次改动会再存 */
function saveDraftNow(pending: MutableRefObject<{ id: string; draft: EmployeeDraft } | null>) {
  const p = pending.current;
  pending.current = null;
  if (p) employeeApi.saveDraftSession(p.id, p.draft).catch(() => undefined);
}

/** 一轮起草的编号：Server 靠它认出「用户已经点了停止」的那一轮 */
const newTurnId = () => `turn-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;

/** 复制：按原员工预填。环境变量、MCP 配置本来就不在 draftOf 里；「允许管理员工」新员工一律关 */
function duplicateDraft(src: TeamEmployee, suffix: string): EmployeeDraft {
  return { ...draftOf(src), name: `${src.name}${suffix}`, allow_manage_employees: undefined, skill_ids: src.skills.map((x) => x.id) };
}

export function CreateEmployeePage() {
  const { t } = useTranslation('teamEmployees');
  const spaceId = useTeamSpaceId();
  const navigate = useNavigate();
  const location = useLocation();
  const dialog = useOptionalConfirmDialog();
  const { dataOwnerId, user } = useAuth();
  const ownerId = dataOwnerId ?? user?.id ?? '';
  const members = useSpaceMembers(spaceId);
  // 地址里的 ?duplicate=<id>：复制模式，直接进表单
  const duplicateId = new URLSearchParams(location.search).get('duplicate');
  const [step, setStep] = useState<Step>(duplicateId ? 'form' : 'choose');
  const [draft, setDraft] = useState<EmployeeDraft>(() => ({ ...EMPTY_DRAFT, avatar: randomAvatar() }));
  const [idea, setIdea] = useState('');
  const [ideaEngine, setIdeaEngine] = useState<Engine>('claude');
  const [busy, setBusy] = useState(false);
  /** 正在起草的那段对话：生成第一版时在 Server 建出来，之后每句、每次手改都落到它名下 */
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [messages, setMessages] = useState<DraftMessage[]>([]);
  const [sending, setSending] = useState(false);
  /** 正在等回复的那句话：先显示在对话里 */
  const [pendingText, setPendingText] = useState('');
  /** 正在跑的那一轮起草：停止时按它放弃、通知 Server */
  const turnRef = useRef<{ id: string; stop: () => void } | null>(null);
  const [duplicate, setDuplicate] = useState<{
    source: TeamEmployee | null;
    state: 'loading' | 'ready' | 'missing' | 'failed';
    message: string;
  }>({ source: null, state: duplicateId ? 'loading' : 'ready', message: '' });
  const [chatError, setChatError] = useState('');
  const [unfinished, setUnfinished] = useState<DraftSessionSummary[]>([]);
  const pendingSave = useRef<{ id: string; draft: EmployeeDraft } | null>(null);
  const [error, setError] = useState<EmployeeError | null>(null);
  /** 服务端说重名的那个名字（本地列表里看不到的员工也可能撞名） */
  const [serverTaken, setServerTaken] = useState('');
  const nameRef = useRef<HTMLInputElement>(null);
  const nameTaken = useNameTaken(spaceId, draft.name) || (!!serverTaken && sameName(serverTaken, draft.name));
  const fail = (e: unknown) => setError(employeeError(t, e));

  // 从小队详情的「新建数字员工」进来时带 ?squad=：建好直接入队并回到小队（照 Multica Create Agent）
  const search = new URLSearchParams(location.search);
  const squadId = search.get('squad');
  const onboarding = search.has(ONBOARDING_PARAM);
  const back = () => navigate(teamPath(spaceId, squadId ? `squads/${squadId}` : 'employees'));
  const patch = (p: Partial<EmployeeDraft>) => setDraft((d) => ({ ...d, ...p }));
  const draftParam = search.get('draft');
  /** 地址里记着正在起草的是哪段，刷新、关掉再开都能接上 */
  const setDraftParam = (id: string | null) => {
    const q = new URLSearchParams(location.search);
    if (id) q.set('draft', id);
    else q.delete('draft');
    navigate({ pathname: location.pathname, search: q.toString() ? `?${q}` : '' }, { replace: true });
  };
  const go = (next: Step) => {
    setError(null);
    if (next === 'choose' && sessionId) {
      // 退回起点：这段对话留着，起点页会提示接着做
      saveDraftNow(pendingSave);
      setSessionId(null);
      setMessages([]);
      setChatError('');
      setDraftParam(null);
    }
    // 从起点页进空白表单：接上上次没建完的手填内容
    if (next === 'form' && !sessionId && !duplicateId) {
      const saved = loadManualDraft(spaceId, ownerId);
      if (saved) setDraft((d) => ({ ...saved, avatar: saved.avatar || d.avatar }));
    }
    setStep(next);
  };

  const resume = (s: DraftSession) => {
    setSessionId(s.id);
    setMessages(s.messages);
    setIdeaEngine(s.engine);
    setDraft((d) => ({ ...EMPTY_DRAFT, avatar: d.avatar, engine: s.engine, ...s.draft }));
    setStep('form');
  };

  const loadDuplicate = () => {
    if (!duplicateId) return () => undefined;
    let live = true;
    setDuplicate({ source: null, state: 'loading', message: '' });
    employeeApi.get(duplicateId).then(
      (src) => {
        if (!live) return;
        setDraft((d) => ({ ...duplicateDraft(src, t('create.duplicateSuffix')), avatar: d.avatar }));
        setDuplicate({ source: src, state: 'ready', message: '' });
      },
      (e) => {
        if (!live) return;
        const err = decodeTeamError(e);
        setDuplicate({ source: null, state: err.status === 404 ? 'missing' : 'failed', message: err.message });
      },
    );
    return () => {
      live = false;
    };
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在要复制的员工 id 变时取
  useEffect(loadDuplicate, [duplicateId]);

  /** 跑一轮起草：返回 null 表示用户点了停止（这一轮的结果丢掉，也不报错） */
  const runTurn = async <T,>(call: (turnId: string) => Promise<T>): Promise<T | null> => {
    const id = newTurnId();
    let stop: () => void = () => undefined;
    const stopped = new Promise<null>((resolve) => {
      stop = () => resolve(null);
    });
    turnRef.current = { id, stop };
    try {
      return await Promise.race([call(id), stopped]);
    } finally {
      if (turnRef.current?.id === id) turnRef.current = null;
    }
  };
  const stopTurn = () => {
    const turn = turnRef.current;
    if (!turn) return;
    turnRef.current = null;
    turn.stop();
    employeeApi.cancelDraft(spaceId, turn.id).catch(() => undefined);
  };

  // 离开页面时放弃还在等的那一轮，否则它回来后会 setState 并把用户拉回表单（stopTurn 每次渲染都是新的，ref 拿最新）
  const stopTurnRef = useRef(stopTurn);
  stopTurnRef.current = stopTurn;
  useEffect(() => () => stopTurnRef.current(), []);

  // 起点页列出没建完的起草；地址带 ?draft= 时直接接上那一段
  useEffect(() => {
    if (step !== 'choose') return;
    employeeApi.draftSessions(spaceId).then(setUnfinished, () => setUnfinished([]));
  }, [spaceId, step]);
  useEffect(() => {
    if (!draftParam || draftParam === sessionId) return;
    let live = true;
    employeeApi.getDraftSession(draftParam).then(
      (s) => live && resume(s),
      () => live && setDraftParam(null),
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在地址里的草稿 id 变时接
  }, [draftParam]);

  // 表单里手改的内容停手 0.8 秒存一次，离开页面时把没存的补上
  useEffect(() => {
    if (!sessionId || sending) return;
    pendingSave.current = { id: sessionId, draft };
    const timer = setTimeout(() => saveDraftNow(pendingSave), 800);
    return () => clearTimeout(timer);
  }, [draft, sessionId, sending]);
  useEffect(() => () => saveDraftNow(pendingSave), []);
  // 手填的表单（不是 AI 起草、不是复制）每改一下就存本机
  useEffect(() => {
    if (step === 'form' && !sessionId && !duplicateId) saveManualDraft(spaceId, ownerId, draft);
  }, [draft, step, sessionId, duplicateId, spaceId, ownerId]);

  const sendChat = async (message: string) => {
    if (!sessionId) return false;
    setSending(true);
    setPendingText(message);
    setChatError('');
    try {
      const out = await runTurn((turn_id) =>
        employeeApi.draft(spaceId, { message, engine: draft.engine, session_id: sessionId, draft, turn_id }),
      );
      if (!out) return false;
      setMessages(out.messages);
      setDraft((d) => ({ ...d, ...out.patch }));
      return true;
    } catch (e) {
      setChatError(employeeError(t, e).text);
      return false;
    } finally {
      setSending(false);
      setPendingText('');
    }
  };

  const discard = async () => {
    if (!sessionId) return;
    const ok =
      !dialog ||
      (await dialog.confirm({
        title: t('create.chat.discardTitle'),
        description: t('create.chat.discardBody'),
        confirmText: t('create.chat.discard'),
        confirmVariant: 'destructive',
      }));
    if (!ok) return;
    pendingSave.current = null;
    await employeeApi.discardDraftSession(sessionId).catch(() => undefined);
    setSessionId(null);
    setMessages([]);
    setChatError('');
    setDraft((d) => ({ ...EMPTY_DRAFT, avatar: d.avatar }));
    setDraftParam(null);
    setStep('choose');
  };

  const generate = async (text = idea) => {
    setBusy(true);
    setError(null);
    try {
      const out = await runTurn((turn_id) => employeeApi.draft(spaceId, { message: text.trim(), engine: ideaEngine, turn_id }));
      if (!out) return;
      setDraft((d) => ({
        ...EMPTY_DRAFT,
        avatar: d.avatar,
        skill_ids: d.skill_ids,
        engine: ideaEngine,
        ...out.patch,
      }));
      setSessionId(out.session_id);
      setMessages(out.messages);
      setIdea('');
      setDraftParam(out.session_id);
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
      clearManualDraft(spaceId, ownerId);
      if (sessionId) {
        // 建好了，这段起草就不再算没建完
        pendingSave.current = null;
        await employeeApi.discardDraftSession(sessionId).catch(() => undefined);
      }
      if (squadId) {
        try {
          await teamApi.post(`/team/v1/squads/${encodeURIComponent(squadId)}/members`, { member_type: 'employee', member_id: saved.id, role: '' });
        } catch (e) {
          toast.error(t('create.squadJoinFailed', { error: decodeTeamError(e).message }));
        }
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

  const elapsed = useElapsedSeconds(busy && step === 'ai');
  const duplicating = !!duplicateId;
  const missingName = !draft.name.trim();
  const missingModel = !draft.model;
  const blocked = step === 'form' && (missingName || nameTaken || missingModel);

  const pageTitle = (
    <span className="flex min-w-0 items-center gap-2">
      <Button variant="secondary" tone="quiet" size="xs" aria-label={t('detail.back')} onClick={back}>
        <ArrowLeft size={14} />
      </Button>
      <span className="truncate">{duplicate.source ? t('create.duplicateTitle', { name: duplicate.source.name }) : t('create.title')}</span>
    </span>
  );

  // 复制：原员工还没取回来 / 不存在 / 取失败，先不画表单
  if (duplicating && duplicate.state !== 'ready') {
    const backToList = (
      <Button size="sm" compact tone="quiet" onClick={back}>
        {t('detail.backToList')}
      </Button>
    );
    return (
      <TeamPage title={pageTitle}>
        {duplicate.state === 'loading' ? (
          <SkeletonDetail />
        ) : duplicate.state === 'missing' ? (
          <LoadFailed title={t('detail.notFoundTitle')} message={t('detail.notFound')}>
            {backToList}
          </LoadFailed>
        ) : (
          <LoadFailed title={t('detail.loadFailedTitle')} message={duplicate.message || t('detail.loadFailedDefault')} onRetry={loadDuplicate}>
            {backToList}
          </LoadFailed>
        )}
      </TeamPage>
    );
  }

  return (
    <TeamPage title={pageTitle}>
      <div className="flex h-full flex-col">
        {onboarding && <OnboardingStrip step="employee" onSkip={() => navigate(teamPath(spaceId, 'employees?new'), { replace: true })} />}
        <div className="flex min-h-0 flex-1">
          {step === 'form' && sessionId && (
            <DraftChat
              messages={messages}
              sending={sending}
              pending={pendingText}
              error={chatError}
              onSend={sendChat}
              onStop={stopTurn}
              onDiscard={() => void discard()}
            />
          )}
          <div className="min-h-0 flex-1 overflow-auto">
            {step === 'choose' && (
              <div className="mx-auto flex min-h-full max-w-3xl flex-col items-center justify-center px-6 py-10 pb-[12vh] text-center">
                <span className="text-12 uppercase tracking-wider text-[var(--text-secondary)]">{t('create.title')}</span>
                <h2 className="mt-2 text-28 font-semibold text-[var(--settings-section-title)]">{t('create.chooseTitle')}</h2>
                <p className="mt-3 max-w-lg text-14 leading-relaxed text-[var(--text-secondary)] [text-wrap:balance]">
                  {t('create.chooseHint')}
                </p>
                <div className="mt-10 grid w-full gap-4 sm:grid-cols-2">
                  <ChoiceCard
                    icon={<FilePlus2 size={18} />}
                    title={t('create.blank')}
                    body={t('create.blankHint')}
                    onClick={() => go('form')}
                  />
                  <ChoiceCard
                    icon={<Sparkles size={18} />}
                    title={t('create.ai')}
                    body={t('create.aiHint')}
                    badge={t('create.recommended')}
                    featured
                    onClick={() => go('ai')}
                  />
                </div>
                <UnfinishedDrafts sessions={unfinished} onResume={setDraftParam} />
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
                  {!idea.trim() && !busy && (
                    <DraftExamples
                      onPick={(text) => {
                        setIdea(text);
                        void generate(text);
                      }}
                    />
                  )}
                  <Field label={t('form.engine')}>
                    <EngineSwitch value={ideaEngine} onChange={setIdeaEngine} />
                  </Field>
                </FormSection>
              </div>
            )}
            {step === 'form' && (
              <div className="mx-auto max-w-3xl px-6 py-6">
                {duplicating && (
                  <p role="note" className="mb-4 rounded-lg bg-[var(--surface-chip)] px-3 py-2 text-13 text-[var(--text-secondary)]">
                    {t('create.duplicateNotice')}
                  </p>
                )}
                <EmployeeForm spaceId={spaceId} value={draft} members={members} nameTaken={nameTaken} nameRef={nameRef} onChange={patch} />
              </div>
            )}
          </div>
        </div>
        {step !== 'choose' && (
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)] px-6 py-3">
            {!duplicating && (
              <Button variant="secondary" size="md" compact className="mr-auto" onClick={() => go('choose')} disabled={busy}>
                {t('create.back')}
              </Button>
            )}
            {error && (
              <p role="alert" className="min-w-0 flex-1 truncate text-right text-sm text-[var(--error-fg)]" title={error.raw}>
                {error.text}
              </p>
            )}
            {!error && blocked && (
              <span className={cn('text-12', nameTaken && !missingName ? 'text-[var(--error-fg)]' : 'text-[var(--text-secondary)]')}>
                {missingName ? t('create.needName') : nameTaken ? t('create.nameTaken') : t('create.needModel')}
              </span>
            )}
            <Button variant="secondary" size="md" compact onClick={back} disabled={busy}>
              {t('common.cancel')}
            </Button>
            {step === 'ai' && busy ? (
              <>
                <span className="text-12 text-[var(--text-secondary)]">
                  {t('create.chat.thinking')}
                  {elapsed > 0 && ` ${t('create.elapsed', { seconds: elapsed })}`}
                </span>
                <Button variant="cta" size="md" compact onClick={stopTurn}>
                  <Square size={13} />
                  {t('create.stop')}
                </Button>
              </>
            ) : step === 'ai' ? (
              <Button variant="cta" size="md" compact onClick={() => void generate()} disabled={!idea.trim()}>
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
