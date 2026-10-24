/**
 * 自动化详情（照 Multica autopilot-detail-page）：头部 暂停 / 启用、编辑、立即运行；属性；触发器；运行历史；
 * Webhook 投递；协作者（管理访问）；危险操作（删除 = 归档）。收到本自动化的 `autopilot:*` 或 `reset` 重取。
 */
import { Pause, Play, X } from 'lucide-react';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router-dom';

import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { teamApi } from '../api';
import { AutopilotDialog, usePickerData } from '../autopilots/AutopilotDialog';
import {
  autopilotErrorText,
  autopilotPath,
  canReplay,
  DELIVERY_ONLY,
  formatDateTime,
  type Autopilot,
  type AutopilotRun,
} from '../autopilots/autopilotData';
import { TriggersSection } from '../autopilots/TriggersSection';
import { TeamPage } from '../components/TeamPage';
import { useTeamEvents } from '../events';
import { teamPath, useTeamSpaceId } from '../nav';
import { useEmployees, useSquadViewer } from '../squads/squadData';

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="flex flex-col gap-2">
      <h2 className="text-13 font-medium">{title}</h2>
      {children}
    </section>
  );
}

function Prop({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-start gap-2 py-1 text-13">
      <span className="w-24 shrink-0 text-muted-foreground">{label}</span>
      <span className="min-w-0 flex-1">{children}</span>
    </div>
  );
}

/** 规则版本里改动的字段 → 属性区的文案 key */
const VERSION_FIELD: Record<string, string> = {
  assignee_type: 'assignee', assignee_id: 'assignee', status: 'ruleStatus', description: 'runbook',
  execution_mode: 'outputMode', issue_title_template: 'titleTemplate', triggers: 'triggers',
};

const STATUS_TONE: Record<string, string> = {
  completed: 'text-[var(--success-fg)]',
  failed: 'text-[var(--error-fg)]',
  rejected: 'text-[var(--error-fg)]',
  skipped: 'text-muted-foreground',
  ignored: 'text-muted-foreground',
};

export function AutopilotDetailPage() {
  const { t, i18n } = useTranslation('teamAutopilots');
  const { confirm } = useConfirmDialog();
  const navigate = useNavigate();
  const spaceId = useTeamSpaceId();
  const autopilotId = useParams<{ autopilotId: string }>().autopilotId ?? '';
  const { members } = useSquadViewer(spaceId);
  const employees = useEmployees(spaceId);
  const pickers = usePickerData(spaceId, employees, members);
  const [ap, setAp] = useState<Autopilot | null>(null);
  const [missing, setMissing] = useState(false);
  const [runs, setRuns] = useState<AutopilotRun[]>([]);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [grantee, setGrantee] = useState('');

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

  if (missing) {
    return <TeamPage title={t('page.title')}><p className="p-6 text-13 text-muted-foreground">{t('detail.notFound')}</p></TeamPage>;
  }
  if (!ap) return <TeamPage title={t('page.title')} />;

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
  const deliveries = runs.filter((r) => r.source === 'webhook');
  const grantable = members.filter((m) => m.kind !== 'ai' && m.user_id !== ap.created_by
    && !ap.collaborators.some((c) => c.user_id === m.user_id));

  return (
    <TeamPage
      title={(
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate">{ap.title}</span>
          <span className={cn('rounded px-1.5 text-11', ap.status === 'active'
            ? 'bg-[var(--success-bg)] text-[var(--success-fg)]' : 'bg-[var(--surface-chip)]')}>
            {t(`status.${ap.status}`)}
          </span>
        </span>
      )}
      actions={canWrite ? (
        <>
          <Button size="sm" variant="secondary" disabled={busy}
            onClick={() => void act(() => teamApi.patch(base, { status: ap.status === 'active' ? 'paused' : 'active' }),
              ap.status === 'active' ? t('detail.paused') : t('detail.resumed'))}>
            {ap.status === 'active' ? <Pause size={14} className="mr-1" /> : <Play size={14} className="mr-1" />}
            {ap.status === 'active' ? t('detail.pause') : t('detail.resume')}
          </Button>
          <Button size="sm" variant="secondary" onClick={() => setEditing(true)}>{t('detail.edit')}</Button>
          <Button size="sm" variant="primary" disabled={busy || ap.status !== 'active'} onClick={() => void runNow()}>
            {t('detail.runNow')}
          </Button>
        </>
      ) : undefined}
    >
      <div className="flex max-w-4xl flex-col gap-6 p-4">
        {ap.pause_reason === 'auto_paused_high_failure_rate' && ap.status === 'paused' && (
          <p role="alert" className="rounded-md bg-[var(--error-bg)] px-3 py-2 text-13 text-[var(--error-fg)]">
            {t('detail.autoPaused')}
          </p>
        )}
        <Section title={t('detail.properties')}>
          <Prop label={t('detail.assignee')}>
            {ap.assignee_name}
            {ap.assignee_type === 'squad' && <span className="ml-1 text-11 text-muted-foreground">{t('page.squadTag')}</span>}
          </Prop>
          <Prop label={t('detail.creator')}>{ap.creator_name}</Prop>
          <Prop label={t('detail.outputMode')}>{t(`mode.${ap.execution_mode}`)}</Prop>
          {ap.execution_mode === 'create_issue' && ap.issue_title_template && (
            <Prop label={t('detail.titleTemplate')}><span className="font-mono text-12">{ap.issue_title_template}</span></Prop>
          )}
          <Prop label={t('detail.project')}>{ap.project_title ?? t('dialog.noProject')}</Prop>
          <Prop label={t('detail.subscribers')}>
            {ap.subscribers.length ? ap.subscribers.map((s) => s.name).join('、') : t('detail.none')}
          </Prop>
          <Prop label={t('detail.runbook')}>
            {ap.description
              ? <div className="text-13"><MarkdownRenderer content={ap.description} workingDir="" /></div>
              : <span className="text-muted-foreground">{t('detail.none')}</span>}
          </Prop>
        </Section>

        <TriggersSection autopilot={ap} spaceId={spaceId} onChanged={load} />

        <Section title={t('detail.history')}>
          {history.length === 0 ? <p className="text-12 text-muted-foreground">{t('detail.noRuns')}</p> : (
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead>
                  <tr className="border-b border-[var(--border-default)] text-left text-12 text-muted-foreground">
                    {(['source', 'time', 'status', 'target', 'reason'] as const)
                      .map((c) => <th key={c} className="py-1.5 pr-3 font-normal">{t(`runs.${c}`)}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {history.map((r) => (
                    <tr key={r.id} className="border-b border-[var(--border-default)] text-13">
                      <td className="py-1.5 pr-3">{t(`source.${r.source}`)}</td>
                      <td className="whitespace-nowrap py-1.5 pr-3 text-12 text-muted-foreground">
                        {formatDateTime(r.triggered_at, i18n.language)}
                      </td>
                      <td className={cn('py-1.5 pr-3 text-12', STATUS_TONE[r.status])}>{t(`runStatus.${r.status}`)}</td>
                      <td className="py-1.5 pr-3 text-12">
                        {r.issue_id ? (
                          <button type="button" className="hover:underline"
                            onClick={() => navigate(teamPath(spaceId, `issues/${r.issue_id}`))}>
                            {r.issue_identifier} {r.issue_title}
                          </button>
                        ) : r.run_id ? (
                          <span title={r.result ?? undefined}>{t('runs.run', { status: r.run_status ?? '' })}</span>
                        ) : '--'}
                      </td>
                      <td className="max-w-[280px] truncate py-1.5 pr-3 text-12 text-muted-foreground" title={r.failure_reason ?? ''}>
                        {r.failure_reason ?? ''}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Section>

        {ap.triggers.some((tr) => tr.kind === 'webhook') && (
          <Section title={t('detail.deliveries')}>
            {deliveries.length === 0 ? <p className="text-12 text-muted-foreground">{t('detail.noDeliveries')}</p> : (
              <ul className="flex flex-col divide-y divide-[var(--border-default)] text-12">
                {deliveries.map((d) => (
                  <li key={d.id} className="flex flex-wrap items-center gap-x-3 py-1.5">
                    <span className="whitespace-nowrap text-muted-foreground">{formatDateTime(d.triggered_at, i18n.language)}</span>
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
            <ul className="flex flex-col gap-1 text-12">
              {(ap.rule_versions ?? []).map((v) => (
                <li key={v.id} className="flex flex-wrap gap-x-3">
                  <span className="whitespace-nowrap text-muted-foreground">{formatDateTime(v.created_at, i18n.language)}</span>
                  <span>{v.actor_type === 'system' ? t('detail.systemActor') : v.actor_name}</span>
                  <span className="text-muted-foreground">
                    {[...new Set(v.changed.map((f) => t(`detail.${VERSION_FIELD[f] ?? 'properties'}`)))].join('、')}
                  </span>
                </li>
              ))}
            </ul>
          </Section>
        )}

        <Section title={t('access.title')}>
          <p className="text-12 text-muted-foreground">{t('access.description')}</p>
          {ap.collaborators.length === 0 && <p className="text-12 text-muted-foreground">{t('access.empty')}</p>}
          <ul className="flex flex-col gap-1">
            {ap.collaborators.map((c) => (
              <li key={c.user_id} className="flex items-center gap-2 text-13">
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
            <div className="flex items-center gap-2">
              <select aria-label={t('access.add')} value={grantee} onChange={(e) => setGrantee(e.target.value)}
                className="h-8 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 text-13">
                <option value="">{t('access.pick')}</option>
                {grantable.map((m) => <option key={m.user_id} value={m.user_id}>{m.display_name || m.username}</option>)}
              </select>
              <Button size="xs" variant="secondary" disabled={!grantee}
                onClick={() => void act(() => teamApi.post(`${base}/collaborators`, { user_id: grantee }), t('access.granted'))
                  .then((ok) => ok && setGrantee(''))}>
                {t('access.add')}
              </Button>
            </div>
          )}
          <p className="text-11 text-muted-foreground">{t('access.ownerNote')}</p>
        </Section>

        {canWrite && (
          <Section title={t('detail.danger')}>
            <div className="flex items-center gap-3 rounded-lg border border-[var(--border-default)] p-3">
              <p className="flex-1 text-12 text-muted-foreground">{t('detail.deleteHint')}</p>
              <Button size="sm" variant="secondary" tone="danger" onClick={() => void remove()}>{t('detail.delete')}</Button>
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
