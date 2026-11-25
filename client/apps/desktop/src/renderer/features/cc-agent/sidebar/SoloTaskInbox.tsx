import { useEffect, useMemo, useState } from 'react';
import { ArchiveRestore, Clock3, Inbox } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import type { Session } from '@/lib/ccAgent.types';
import { SessionEntryRows, type SessionEntryRowsProps } from './SessionEntryList';

type Snooze = { since: number; until: number };
type Snoozes = Record<string, Snooze>;
type InboxSection = 'pending' | 'working' | 'snoozed' | 'archived';
const sections: readonly InboxSection[] = ['pending', 'working', 'snoozed', 'archived'];
const hour = 60 * 60 * 1000;
const snoozePresets = [
  { value: 'hour', delay: hour },
  { value: 'day', delay: 24 * hour },
  { value: 'indefinite', delay: Number.MAX_SAFE_INTEGER },
] as const;

function readSnoozes(key: string): Snoozes {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key) ?? '{}');
    if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) return {};
    return Object.fromEntries(Object.entries(stored).filter(([, value]) =>
      value && Number.isFinite(value.since) && Number.isFinite(value.until)));
  } catch {
    return {};
  }
}

export function soloInboxSection(
  session: Pick<Session, 'status' | 'userSendAt'>,
  snooze: Snooze | undefined,
  running: boolean,
  needsAttention: boolean,
  now: number,
): InboxSection {
  if (session.status === 'archived') return 'archived';
  if (snooze && snooze.until > now && !(Date.parse(session.userSendAt ?? '') > snooze.since)) return 'snoozed';
  return running && !needsAttention ? 'working' : 'pending';
}

interface SoloTaskInboxProps extends Omit<SessionEntryRowsProps, 'entries'> {
  owner: string;
  sessions: readonly Session[];
  awaitingIds: ReadonlySet<string>;
  followingIds: ReadonlySet<string>;
  onMarkRead: (sessionId: string) => void;
}

export function SoloTaskInbox({ owner, sessions, awaitingIds, followingIds, onMarkRead, ...rows }: SoloTaskInboxProps) {
  const { t } = useTranslation();
  const key = `cc-agent.solo-inbox.snoozes:${owner}`;
  const [snoozes, setSnoozes] = useState(() => readSnoozes(key));
  const [now, setNow] = useState(Date.now);
  const [snoozeMenuId, setSnoozeMenuId] = useState<string | null>(null);
  const [markReadHover, setMarkReadHover] = useState<{
    sessionId: string;
    groups: Record<InboxSection, Session[]>;
  } | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<InboxSection>>(() => new Set(['pending']));
  const [pageSizes, setPageSizes] = useState<Partial<Record<InboxSection, number>>>({});

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === key) setSnoozes(readSnoozes(key));
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [key]);
  useEffect(() => {
    const next = Object.values(snoozes).reduce((minimum, { until }) =>
      until > now ? Math.min(until, minimum) : minimum, Infinity);
    if (!Number.isFinite(next) || next - now > 2_147_483_647) return;
    const timer = window.setTimeout(() => setNow(Date.now()), Math.max(0, next - Date.now()));
    return () => window.clearTimeout(timer);
  }, [now, snoozes]);

  const groups = useMemo(() => {
    const result: Record<InboxSection, Session[]> = { pending: [], working: [], snoozed: [], archived: [] };
    for (const session of sessions) {
      if (session.status === 'deleted') continue;
      result[soloInboxSection(
        session, snoozes[session.id],
        rows.runningSessionIds.has(session.id) ||
          (followingIds.has(session.id) && !rows.notifications.has(session.id)),
        awaitingIds.has(session.id), now,
      )].push(session);
    }
    for (const group of Object.values(result)) {
      group.sort((a, b) =>
        Number(rows.notifications.has(b.id)) - Number(rows.notifications.has(a.id)) ||
        (b.userSendAt ?? b.updatedAt).localeCompare(a.userSendAt ?? a.updatedAt));
    }
    result.snoozed.sort((a, b) => snoozes[a.id].until - snoozes[b.id].until);
    return result;
  }, [awaitingIds, followingIds, now, rows.notifications, rows.runningSessionIds, sessions, snoozes]);

  // A task can finish while the user is about to click another row's action.
  // Keep the visible positions stable for the gesture and read updated row data by ID.
  const visibleGroups = useMemo(() => {
    if (!markReadHover) return groups;
    const current = new Map(sessions.filter((session) => session.status !== 'deleted')
      .map((session) => [session.id, session]));
    const rowsIn = (section: InboxSection) => markReadHover.groups[section].flatMap((session) => {
      const live = current.get(session.id);
      return live ? [live] : [];
    });
    return {
      pending: rowsIn('pending'),
      working: rowsIn('working'),
      snoozed: rowsIn('snoozed'),
      archived: rowsIn('archived'),
    };
  }, [groups, markReadHover, sessions]);

  useEffect(() => {
    if (markReadHover && (!rows.notifications.has(markReadHover.sessionId) ||
      awaitingIds.has(markReadHover.sessionId) ||
      !sessions.some((session) => session.id === markReadHover.sessionId && session.status === 'active'))) {
      setMarkReadHover(null);
    }
  }, [awaitingIds, markReadHover, rows.notifications, sessions]);

  function updateSnooze(id: string, delay?: number) {
    const since = Date.now();
    const next = readSnoozes(key);
    if (delay === undefined) delete next[id];
    else next[id] = { since, until: Math.min(Number.MAX_SAFE_INTEGER, since + delay) };
    try {
      localStorage.setItem(key, JSON.stringify(next));
    } catch {
      return;
    }
    setNow(since);
    setSnoozes(next);
    setSnoozeMenuId(null);
  }

  return (
    <div className="flex min-w-0 flex-col gap-2 px-2" data-testid="solo-task-inbox">
      {sections.map((section) => {
        const group = visibleGroups[section];
        const opened = expanded.has(section);
        const limit = pageSizes[section] ?? 30;
        return (
          <section key={section} className="flex flex-col">
            <Button type="button" variant="secondary" tone="quiet" aria-expanded={opened}
              className="justify-between text-left"
              onClick={() => setExpanded((current) => {
                const next = new Set(current);
                if (next.has(section)) next.delete(section);
                else next.add(section);
                return next;
              })}>
              {t(`ccAgent.sidebar.soloInbox.${section}`)}
              <span className="tabular-nums">{group.length}</span>
            </Button>
            {opened && group.length === 0 && (
              <p className="px-3 py-2 text-xs text-[var(--text-tertiary)]">{t('ccAgent.sidebar.soloInbox.empty')}</p>
            )}
            {opened && group.slice(0, limit).map((session) => (
              <div key={session.id} className="flex min-w-0 flex-wrap items-center gap-1">
                <div className="min-w-0 flex-1">
                  <SessionEntryRows {...rows} entries={[{ kind: 'session', session }]} />
                </div>
                {section === 'archived' ? (
                  <Button type="button" size="xs" compact variant="secondary" tone="quiet"
                    aria-label={t('ccAgent.sidebar.soloInbox.restore')}
                    onClick={() => rows.onAction(session.id, 'unarchive')}><ArchiveRestore size={14} /></Button>
                ) : (
                  <Button type="button" size="xs" compact variant="secondary" tone="quiet"
                    aria-label={t(`ccAgent.sidebar.soloInbox.${section === 'snoozed' ? 'wake' : 'snooze'}`)}
                    onClick={() => section === 'snoozed' ? updateSnooze(session.id) :
                      setSnoozeMenuId(snoozeMenuId === session.id ? null : session.id)}><Clock3 size={14} /></Button>
                )}
                {rows.notifications.has(session.id) && !awaitingIds.has(session.id) && section !== 'archived' && (
                  <Button type="button" size="xs" compact variant="secondary" tone="quiet"
                    aria-label={t('ccAgent.sidebar.soloInbox.markRead')}
                    onPointerEnter={(event) => {
                      if (event.pointerType !== 'touch') {
                        setMarkReadHover({ sessionId: session.id, groups: visibleGroups });
                      }
                    }}
                    onPointerLeave={() => setMarkReadHover(null)}
                    onPointerCancel={() => setMarkReadHover(null)}
                    onClick={() => {
                      setMarkReadHover(null);
                      onMarkRead(session.id);
                    }}><Inbox size={14} /></Button>
                )}
                {snoozeMenuId === session.id && section !== 'snoozed' && (
                  <div className="flex w-full flex-wrap gap-1 pl-3">
                    {snoozePresets.map(({ value, delay }) => (
                      <Button key={value} type="button" size="sm" variant="secondary"
                        onClick={() => updateSnooze(session.id, delay)}>
                        {t(`ccAgent.sidebar.soloInbox.${value}`)}
                      </Button>
                    ))}
                  </div>
                )}
              </div>
            ))}
            {opened && group.length > limit && (
              <Button type="button" variant="secondary" tone="quiet" onClick={() =>
                setPageSizes({ ...pageSizes, [section]: limit + 30 })}>
                {t('ccAgent.sidebar.soloInbox.more')}
              </Button>
            )}
          </section>
        );
      })}
    </div>
  );
}
