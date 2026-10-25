/**
 * 自动化详情（照 Multica autopilot-detail-page）：标题行「自动化 › 名称」+ 启用开关 + 带颜色的状态（启用绿、已暂停黄），右侧描边
 * 「编辑」和深色「立即运行」；下面每个分区都是「13px 加粗标题 + 和触发器同款的卡片」：属性（两列，数字员工代建的写「X（代 Y 创建）」）、
 * Runbook（标题字号封顶）、触发器、运行历史（空时卡片里一行灰字；原因用任务页同一套失败文案、原始报错在悬停里，
 * 窄窗口原因折到任务列第二行）、Webhook 投递、规则版本（暂停 / 恢复分开写）、协作者、
 * 红色的危险操作（删除 = 归档）。收到本自动化的 `autopilot:*` 或 `reset` 重取。
 */
import { ChevronRight, Pencil, Play, Plus, X } from 'lucide-react';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router-dom';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { teamApi } from '../api';
import { AutopilotDialog, usePickerData } from '../autopilots/AutopilotDialog';
import {
  autopilotErrorText,
  autopilotPath,
  canReplay,
  CARD,
  DELIVERY_ONLY,
  FIELD_LABEL,
  formatShortDateTime,
  GROUP_TITLE,
  STATUS_TEXT,
  type Autopilot,
  type AutopilotRun,
  type RuleVersion,
} from '../autopilots/autopilotData';
import { TriggersSection } from '../autopilots/TriggersSection';
import { TeamPage } from '../components/TeamPage';
import { useTeamEvents } from '../events';
import { teamPath, useTeamSpaceId } from '../nav';
import { ActorAvatar, OptionsPicker } from '../issues/pickers';
import { TeamMarkdown } from '../issues/mentions';
import { useSpace } from '../spaces/useSpace';
import { useEmployees } from '../squads/squadData';
import { useNarrowWindow } from '../useNarrowWindow';

/** 分区：13px 加粗标题 + 卡片（和触发器卡片同款） */
function Section({ title, children, danger = false, bare = false }: {
  title: string;
  children: ReactNode;
  danger?: boolean;
  /** 内容自己带卡片（表格） */
  bare?: boolean;
}) {
  return (
    <section aria-label={title} className="flex flex-col gap-2">
      <h2 className={cn(GROUP_TITLE, danger && 'text-[var(--error-fg)]')}>{title}</h2>
      {bare ? children : (
        <div className={cn(CARD, 'flex flex-col gap-2 p-4',
          danger && 'border-[color-mix(in_srgb,var(--error-fg)_35%,transparent)]')}>
          {children}
        </div>
      )}
    </section>
  );
}

function Prop({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1 text-14">
      <span className={FIELD_LABEL}>{label}</span>
      <span className="min-w-0 truncate">{children}</span>
    </div>
  );
}

/** 卡片里居中的一行灰字（空状态） */
const EMPTY_LINE = 'py-4 text-center text-13 text-muted-foreground';

/** Runbook 里的 Markdown 标题封顶到正文大小，不把页面撑开 */
const RUNBOOK_CLASS = '[&_h1]:!my-2 [&_h1]:!text-[15px] [&_h1]:!font-semibold [&_h2]:!my-2 [&_h2]:!text-[14px] [&_h2]:!font-semibold '
  + '[&_h3]:!text-[14px] [&_h4]:!text-[14px]';

/** 规则版本里改动的字段 → 属性区的文案 key */
const VERSION_FIELD: Record<string, string> = {
  assignee_type: 'assignee', assignee_id: 'assignee', status: 'ruleStatus', description: 'runbook',
  execution_mode: 'outputMode', issue_title_template: 'titleTemplate', triggers: 'triggers',
};

/** 新建那一版把这些字段全记成「改了」，显示成「新建」 */
const CREATED_FIELDS = 6;

const STATUS_TONE: Record<string, string> = {
  completed: 'text-[var(--success-fg)]',
  failed: 'text-[var(--error-fg)]',
  rejected: 'text-[var(--error-fg)]',
  skipped: 'text-muted-foreground',
  ignored: 'text-muted-foreground',
};

export function AutopilotDetailPage() {
  const { t, i18n } = useTranslation('teamAutopilots');
  const { t: tRuns } = useTranslation('teamRuns');
  const narrow = useNarrowWindow();
  const { confirm } = useConfirmDialog();
  const navigate = useNavigate();
  const spaceId = useTeamSpaceId();
  const autopilotId = useParams<{ autopilotId: string }>().autopilotId ?? '';
  const { space, members } = useSpace(spaceId);
  const employees = useEmployees(spaceId);
  const pickers = usePickerData(spaceId, employees, members, space?.name);
  const [ap, setAp] = useState<Autopilot | null>(null);
  const [missing, setMissing] = useState(false);
  const [runs, setRuns] = useState<AutopilotRun[]>([]);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);

  const base = autopilotPath(autopilotId);
  const load = useCallback(() => {
    teamApi
      .get<Autopilot>(base)
      .then((value) => {
        setAp(value);
        setMissing(false);
      })
      .catch(() => setMissing(true));
    teamApi.get<AutopilotRun[]>(`${base}/runs`).then((r) => setRuns(Array.isArray(r) ? r : [])).catch(() => setRuns([]));
  }, [base]);
  useEffect(load, [load]);
  useTeamEvents((e) => {
    if (e.type === 'reset') load();
    else if (e.type.startsWith('autopilot:') && (e.payload as { autopilot_id?: string })?.autopilot_id === autopilotId) load();
  });

  /** 标题行的「自动化 ›」面包屑，点它回列表 */
  const crumb = (leaf?: ReactNode) => (
    <span className="flex min-w-0 items-center gap-1">
      <button type="button" style={WINDOW_NO_DRAG_STYLE} onClick={() => navigate(teamPath(spaceId, 'autopilots'))}
        className="shrink-0 rounded px-1 font-normal text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]">
        {t('page.title')}
      </button>
      {leaf && <ChevronRight size={13} className="shrink-0 text-[var(--text-tertiary)]" />}
      {leaf}
    </span>
  );

  if (missing) {
    return <TeamPage title={crumb()}><p className="p-6 text-13 text-muted-foreground">{t('detail.notFound')}</p></TeamPage>;
  }
  if (!ap) return <TeamPage title={crumb()} />;

  const archived = ap.status === 'archived';
  const canWrite = Boolean(ap.can_write) && !archived;
  const act = async (fn: () => Promise<unknown>, success: string) => {
    setBusy(true);
    try {
      await fn();
      toast.success(success);
      load();
      return true;
    } catch (error) {
      toast.error(autopilotErrorText(t, error));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const runNow = async () => {
    setBusy(true);
    try {
      const run = await teamApi.post<AutopilotRun>(`${base}/trigger`);
      if (run.status === 'skipped') toast.error(t('detail.runSkipped', { reason: run.failure_reason ?? '' }));
      else toast.success(t('detail.triggered'));
      load();
    } catch (error) {
      toast.error(autopilotErrorText(t, error));
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    if (!(await confirm({
      title: t('detail.deleteTitle'), description: t('detail.deleteDescription', { title: ap.title }),
      confirmText: t('detail.deleteConfirm'), confirmVariant: 'destructive',
    }))) return;
    if (await act(() => teamApi.del(base), t('detail.deleted'))) navigate(teamPath(spaceId, 'autopilots'));
  };

  const history = runs.filter((r) => !DELIVERY_ONLY.has(r.status));
  /** 任务运行失败的用任务页那套文案（「工作环境准备失败：多半是克隆仓库失败…」），其余照原因原文 */
  const reasonText = (r: AutopilotRun) => {
    if (!r.failure_code) return r.failure_reason ?? '';
    const label = tRuns(`failure.${r.failure_code}`, { defaultValue: r.failure_code });
    const hint = tRuns(`failureHint.${r.failure_code}`, { defaultValue: '' });
    return hint ? `${label}：${hint}` : label;
  };
  const deliveries = runs.filter((r) => r.source === 'webhook');
  const grantable = members.filter((m) => m.kind !== 'ai' && m.user_id !== ap.created_by
    && !ap.collaborators.some((c) => c.user_id === m.user_id));

  /** 新建 / 暂停 / 恢复 / 删除单独说，其余列出改了哪些 */
  const versionLabel = (v: RuleVersion) => {
    if (v.changed.length >= CREATED_FIELDS) return t('detail.versionCreated');
    const status = v.config_summary?.status;
    return [...new Set(v.changed.map((f) => (f === 'status' && status
      ? t(`detail.versionStatus.${status}`)
      : t(`detail.${VERSION_FIELD[f] ?? 'properties'}`))))].join('、');
  };
  const versionActor = (v: RuleVersion) => {
    if (v.actor_type === 'system') return t('detail.systemActor');
    return v.actor_type === 'employee' && v.on_behalf_of_name
      ? t('detail.onBehalf', { employee: v.actor_name, creator: v.on_behalf_of_name })
      : v.actor_name;
  };

  return (
    <TeamPage
      title={crumb(
        <span className="flex min-w-0 items-center gap-2.5">
          <span className="truncate">{ap.title}</span>
          {!archived && (
            <Switch checked={ap.status === 'active'} disabled={!canWrite || busy} aria-label={t('detail.statusSwitch')}
              onCheckedChange={(on: boolean) => void act(() => teamApi.patch(base, { status: on ? 'active' : 'paused' }),
                on ? t('detail.resumed') : t('detail.paused'))} />
          )}
          <span className={cn('shrink-0 text-12 font-normal', STATUS_TEXT[ap.status] ?? 'text-muted-foreground')}>
            {t(`status.${ap.status}`)}
          </span>
        </span>
      )}
      actions={canWrite ? (
        <>
          {/* 壁纸上默认描边几乎看不见，加深一档 */}
          <Button size="md" variant="secondary" compact onClick={() => setEditing(true)}
            className="[--button-face-border:var(--text-tertiary-stone)]">
            <Pencil className="h-3.5 w-3.5" />{t('detail.edit')}
          </Button>
          <Button size="md" variant="cta" compact disabled={busy || ap.status !== 'active'} onClick={() => void runNow()}>
            <Play className="h-3.5 w-3.5" />{t('detail.runNow')}
          </Button>
        </>
      ) : undefined}
    >
      <div className="mx-auto flex max-w-4xl flex-col gap-7 px-6 py-5">
        {ap.pause_reason === 'auto_paused_high_failure_rate' && ap.status === 'paused' && (
          <p role="alert" className="rounded-md bg-[var(--error-bg)] px-3 py-2 text-13 text-[var(--error-fg)]">
            {t('detail.autoPaused')}
          </p>
        )}
        <Section title={t('detail.properties')}>
          <div className="grid grid-cols-1 gap-x-8 gap-y-3 sm:grid-cols-2">
            <Prop label={t('detail.assignee')}>
              <span className="inline-flex max-w-full items-center gap-1.5">
                <ActorAvatar name={ap.assignee_name} type={ap.assignee_type} id={ap.assignee_id} />
                <span className="truncate">{ap.assignee_name}</span>
                {ap.assignee_type === 'squad' && <span className="text-11 text-muted-foreground">{t('page.squadTag')}</span>}
              </span>
            </Prop>
            <Prop label={t('detail.creator')}>
              {ap.created_via_employee_name
                ? t('detail.createdVia', { employee: ap.created_via_employee_name, creator: ap.creator_name })
                : ap.creator_name}
            </Prop>
            <Prop label={t('detail.outputMode')}>{t(`mode.${ap.execution_mode}`)}</Prop>
            <Prop label={t('detail.project')}>{ap.project_title ?? t('dialog.noProject')}</Prop>
            {ap.execution_mode === 'create_issue' && ap.issue_title_template && (
              <Prop label={t('detail.titleTemplate')}><span className="font-mono text-12">{ap.issue_title_template}</span></Prop>
            )}
            <Prop label={t('detail.subscribers')}>
              {ap.subscribers.length ? ap.subscribers.map((s) => s.name).join('、') : t('detail.none')}
            </Prop>
          </div>
        </Section>

        <Section title={t('detail.runbook')}>
          {ap.description
            ? <div className={RUNBOOK_CLASS}><TeamMarkdown content={ap.description} /></div>
            : <span className="text-14 text-muted-foreground">{t('detail.none')}</span>}
        </Section>

        <TriggersSection autopilot={ap} spaceId={spaceId} onChanged={load} />

        <Section title={t('detail.history')} bare>
          {history.length === 0 ? (
            <div className={CARD}><p className={EMPTY_LINE}>{t('detail.noRuns')}</p></div>
          ) : (
            <div className={cn(CARD, 'overflow-x-auto')}>
              <table className="w-full">
                <thead>
                  <tr className="border-b border-[var(--settings-theme-card-border)] text-left text-12 text-muted-foreground">
                    {(['source', 'time', 'status', 'target', ...(narrow ? [] : ['reason' as const])] as const)
                      .map((c) => <th key={c} className="whitespace-nowrap px-3 py-2 font-normal">{t(`runs.${c}`)}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {history.map((r) => (
                    <tr key={r.id} className="border-b border-[var(--settings-theme-card-border)] text-13 last:border-b-0">
                      <td className="whitespace-nowrap px-3 py-2">{t(`source.${r.source}`)}</td>
                      <td className="whitespace-nowrap px-3 py-2 text-12 text-muted-foreground">
                        {formatShortDateTime(r.triggered_at, i18n.language)}
                      </td>
                      <td className={cn('whitespace-nowrap px-3 py-2 text-12', STATUS_TONE[r.status])}>{t(`runStatus.${r.status}`)}</td>
                      <td className="px-3 py-2 text-12">
                        {r.issue_id ? (
                          <button type="button" className="hover:underline"
                            onClick={() => navigate(teamPath(spaceId, `issues/${r.issue_id}`))}>
                            {r.issue_identifier} {r.issue_title}
                          </button>
                        ) : r.run_id ? (
                          <span title={r.result ?? undefined}>{t('runs.run', { status: r.run_status ?? '' })}</span>
                        ) : '--'}
                        {narrow && reasonText(r) && (
                          <p className="mt-0.5 line-clamp-2 text-muted-foreground" title={r.failure_reason ?? ''}>{reasonText(r)}</p>
                        )}
                      </td>
                      {!narrow && (
                        <td className="max-w-[280px] truncate px-3 py-2 text-12 text-muted-foreground" title={r.failure_reason ?? ''}>
                          {reasonText(r)}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Section>

        {ap.triggers.some((tr) => tr.kind === 'webhook') && (
          <Section title={t('detail.deliveries')}>
            {deliveries.length === 0 ? <p className={EMPTY_LINE}>{t('detail.noDeliveries')}</p> : (
              <ul className="-my-1.5 flex flex-col divide-y divide-[var(--settings-theme-card-border)] text-12">
                {deliveries.map((d) => (
                  <li key={d.id} className="flex flex-wrap items-center gap-x-3 py-1.5">
                    <span className="whitespace-nowrap text-muted-foreground">{formatShortDateTime(d.triggered_at, i18n.language)}</span>
                    <span className="font-mono">{d.event}</span>
                    <span className={STATUS_TONE[d.status]}>{t(`runStatus.${d.status}`)}</span>
                    {d.dedupe_key && <span className="text-muted-foreground">{t('detail.dedupeKey', { key: d.dedupe_key })}</span>}
                    {d.failure_reason && <span className="text-muted-foreground">{d.failure_reason}</span>}
                    {canWrite && canReplay(d) && (
                      <Button size="xxs" variant="secondary" className="ml-auto" disabled={busy || ap.status !== 'active'}
                        onClick={() => void act(() => teamApi.post(`${base}/runs/${encodeURIComponent(d.id)}/replay`),
                          t('detail.replayed'))}>
                        {t('detail.replay')}
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </Section>
        )}

        {(ap.rule_versions ?? []).length > 0 && (
          <Section title={t('detail.versions')}>
            <ul className="flex flex-col gap-1.5 text-13">
              {(ap.rule_versions ?? []).map((v) => (
                <li key={v.id} className="flex flex-wrap gap-x-3">
                  <span className="whitespace-nowrap text-12 text-muted-foreground">{formatShortDateTime(v.created_at, i18n.language)}</span>
                  <span>{versionActor(v)}</span>
                  <span className="text-muted-foreground">{versionLabel(v)}</span>
                </li>
              ))}
            </ul>
          </Section>
        )}

        <Section title={t('access.title')}>
          <p className="text-13 text-muted-foreground">{t('access.description')}</p>
          {ap.collaborators.length === 0 && <p className="text-13 text-muted-foreground">{t('access.empty')}</p>}
          <ul className="flex flex-col gap-1">
            {ap.collaborators.map((c) => (
              <li key={c.user_id} className="flex items-center gap-2 text-13">
                <ActorAvatar name={c.name} />
                <span className="flex-1">{c.name}</span>
                {ap.can_manage_access && !archived && (
                  <button type="button" aria-label={t('access.remove', { name: c.name })}
                    className="rounded p-1 text-muted-foreground hover:bg-[var(--surface-hover)]"
                    onClick={() => void act(() => teamApi.del(`${base}/collaborators/${encodeURIComponent(c.user_id)}`),
                      t('access.revoked'))}>
                    <X size={14} />
                  </button>
                )}
              </li>
            ))}
          </ul>
          {ap.can_manage_access && !archived && (
            <OptionsPicker ariaLabel={t('access.add')} width="w-64"
              options={grantable.map((m) => ({ value: m.user_id, label: m.display_name || m.username,
                icon: <ActorAvatar name={m.display_name || m.username} /> }))}
              selected={[]}
              onSelect={(userId) => void act(() => teamApi.post(`${base}/collaborators`, { user_id: userId }), t('access.granted'))}
              trigger={
                <Button size="sm" variant="secondary" compact className="self-start" disabled={busy || grantable.length === 0}>
                  <Plus className="h-3.5 w-3.5" />{t('access.add')}
                </Button>
              } />
          )}
          <p className="text-12 text-muted-foreground">{t('access.ownerNote')}</p>
        </Section>

        {canWrite && (
          <Section title={t('detail.danger')} danger>
            <div className="flex items-center gap-3">
              <p className="flex-1 text-13 text-muted-foreground">{t('detail.deleteHint')}</p>
              <Button size="sm" variant="secondary" tone="danger-surface" onClick={() => void remove()}>{t('detail.delete')}</Button>
            </div>
          </Section>
        )}
      </div>
      <AutopilotDialog open={editing} onOpenChange={setEditing} spaceId={spaceId} data={pickers} editing={ap}
        onSaved={() => {
          toast.success(t('dialog.updated'));
          load();
        }} />
    </TeamPage>
  );
}
