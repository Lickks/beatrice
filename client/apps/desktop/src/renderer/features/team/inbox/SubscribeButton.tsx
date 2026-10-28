/**
 * 任务详情头部的订阅控件（照 Multica issue-detail 订阅区）：订阅 / 取消订阅（有子任务时可选「连同子任务」），
 * 订阅者头像组，点开可勾选成员与数字员工的订阅。订阅者列表没取到之前不显示按钮，免得点出反效果。
 *
 * 头像和任务详情其他地方同一个 ActorAvatar（数字员工用员工头像，`working` 里的加绿点）。
 *
 *   <SubscribeButton issueId={issue.id} working={runningEmployeeIds} />
 */
import { Bell, BellOff, Check, Users } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { teamApi } from '../api';
import { matchesPinyin } from '../employees/activity';
import { useTeamEvents } from '../events';
import { useTeamSpaceId } from '../nav';
import { useSpace } from '../spaces/useSpace';
import { ActorAvatar } from '../issues/pickers';

export interface IssueSubscriber {
  issue_id: string;
  user_id: string;
  user_type: 'member' | 'employee';
  name: string;
  reason: string;
  created_at: string;
}

interface EmployeeLite {
  id: string;
  name: string;
  archived_at?: string | null;
}

const ACTION_CLASS =
  'flex h-6 items-center rounded-md border border-[var(--border-default)] px-2 text-12 text-muted-foreground transition-colors hover:bg-sidebar-item-hover hover:text-foreground disabled:opacity-50 max-[900px]:px-1.5';

/** 窗口窄于 900 或 `compact`（任务详情头部挤）时收成图标（顶栏给面包屑里的任务编号让位） */
function ActionLabel({ text, subscribed, compact }: { text: string; subscribed: boolean; compact: boolean }) {
  const Icon = subscribed ? BellOff : Bell;
  if (compact) return <Icon size={13} aria-hidden />;
  return (
    <>
      <span className="max-[900px]:hidden">{text}</span>
      <Icon size={13} className="hidden max-[900px]:block" aria-hidden />
    </>
  );
}

export function SubscribeButton({
  issueId,
  working,
  compact = false,
}: {
  issueId: string;
  working?: Set<string>;
  /** 头部放不下时只留铃铛图标 */
  compact?: boolean;
}) {
  const { t } = useTranslation('teamInbox');
  const spaceId = useTeamSpaceId();
  const { members, myId } = useSpace(spaceId);
  const [subscribers, setSubscribers] = useState<IssueSubscriber[] | null>(null);
  const [employees, setEmployees] = useState<EmployeeLite[]>([]);
  const [hasChildren, setHasChildren] = useState<boolean | null>(null);
  const [search, setSearch] = useState('');

  const issuePath = `/team/v1/issues/${encodeURIComponent(issueId)}`;
  const refresh = useCallback(() => {
    teamApi
      .get<IssueSubscriber[]>(`${issuePath}/subscribers`)
      .then((list) => setSubscribers(Array.isArray(list) ? list : []))
      .catch(() => setSubscribers(null));
    teamApi
      .get<{ issues?: unknown[] }>(`${issuePath}/children`)
      .then((res) => setHasChildren((res?.issues?.length ?? 0) > 0))
      .catch(() => setHasChildren(null));
  }, [issuePath]);
  useEffect(refresh, [refresh]);
  useEffect(() => {
    teamApi
      .get<EmployeeLite[]>(`/team/v1/spaces/${encodeURIComponent(spaceId)}/employees`)
      .then((list) => setEmployees(Array.isArray(list) ? list.filter((e) => !e.archived_at) : []))
      .catch(() => setEmployees([]));
  }, [spaceId]);
  useTeamEvents((e) => {
    const payload = e.payload as { issue_id?: string; issue?: { parent_id?: string } } | undefined;
    if (e.type === 'reset') refresh();
    else if (e.type.startsWith('subscriber:') && payload?.issue_id === issueId) refresh();
    else if (e.type === 'issue:created' && payload?.issue?.parent_id === issueId) refresh();
  });

  const isSubscribed = !!myId && !!subscribers?.some((s) => s.user_id === myId);

  /** 照 Multica useToggleIssueSubscriber：先把订阅者列表改成点完的样子，失败退回并 toast，结束都重取对账 */
  const call = async (action: 'subscribe' | 'unsubscribe' | 'unsubscribe/subtree', userId?: string) => {
    const who = userId ?? myId;
    const before = subscribers;
    if (who && before) {
      const bot = employees.find((e) => e.id === who);
      const human = members.find((m) => m.user_id === who);
      setSubscribers(
        action !== 'subscribe'
          ? before.filter((s) => s.user_id !== who)
          : before.some((s) => s.user_id === who)
            ? before
            : [
                ...before,
                {
                  issue_id: issueId,
                  user_id: who,
                  user_type: bot ? 'employee' : 'member',
                  name: bot?.name ?? (human?.display_name || human?.username) ?? '',
                  reason: 'manual',
                  created_at: new Date().toISOString(),
                },
              ],
      );
    }
    try {
      await teamApi.post(`${issuePath}/${action}`, userId ? { user_id: userId } : {});
      if (action === 'unsubscribe/subtree') toast.success(t('subscribe.unsubscribe_subtree_succeeded'));
    } catch {
      setSubscribers(before);
      toast.error(t('subscribe.failed'));
    } finally {
      refresh();
    }
  };

  const q = search.trim().toLowerCase();
  const humans = members.filter((m) => m.kind !== 'ai' && [m.display_name || m.username].some((n) => n.toLowerCase().includes(q) || matchesPinyin(n, q)));
  const bots = employees.filter((e) => e.name.toLowerCase().includes(q) || matchesPinyin(e.name, q));
  const subbed = (id: string) => !!subscribers?.some((s) => s.user_id === id);

  const row = (id: string, type: 'member' | 'employee', name: string) => {
    const on = subbed(id);
    return (
      <button
        key={`${type}-${id}`}
        type="button"
        role="menuitemcheckbox"
        aria-checked={on}
        disabled={subscribers === null}
        onClick={() => void call(on ? 'unsubscribe' : 'subscribe', id)}
        className="flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-13 hover:bg-sidebar-item-hover disabled:opacity-50"
      >
        <span
          className={cn(
            'flex size-4 shrink-0 items-center justify-center rounded border border-[var(--border-default)]',
            on && 'border-primary bg-primary text-primary-foreground',
          )}
        >
          {on && <Check size={11} strokeWidth={3} />}
        </span>
        <ActorAvatar type={type} id={id} name={name} working={working?.has(id)} className="h-5 w-5 text-10" />
        <span className="min-w-0 flex-1 truncate">{name}</span>
      </button>
    );
  };

  return (
    <div className="flex items-center gap-2">
      {subscribers !== null &&
        (!isSubscribed || hasChildren === false ? (
          <button
            type="button"
            className={cn(ACTION_CLASS, compact && 'px-1.5')}
            disabled={!myId}
            aria-label={isSubscribed ? t('subscribe.unsubscribe') : t('subscribe.subscribe')}
            title={isSubscribed ? t('subscribe.unsubscribe') : t('subscribe.subscribe')}
            onClick={() => void call(isSubscribed ? 'unsubscribe' : 'subscribe')}
          >
            <ActionLabel
              text={isSubscribed ? t('subscribe.unsubscribe') : t('subscribe.subscribe')}
              subscribed={isSubscribed}
              compact={compact}
            />
          </button>
        ) : (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className={cn(ACTION_CLASS, compact && 'px-1.5')}
                disabled={!myId}
                aria-label={t('subscribe.unsubscribe')}
                title={t('subscribe.unsubscribe')}
              >
                <ActionLabel text={t('subscribe.unsubscribe')} subscribed compact={compact} />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => void call('unsubscribe')}>{t('subscribe.unsubscribe_this')}</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => void call('unsubscribe/subtree')}>
                {t('subscribe.unsubscribe_subtree')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ))}
      <Popover onOpenChange={(open) => !open && setSearch('')}>
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={t('subscribe.subscribers')}
            title={t('subscribe.subscribers')}
            className="flex items-center transition-opacity hover:opacity-80"
          >
            {subscribers && subscribers.length > 0 ? (
              <span className="flex -space-x-1.5">
                {subscribers.slice(0, 4).map((s) => (
                  <ActorAvatar
                    key={s.user_id}
                    type={s.user_type}
                    id={s.user_id}
                    name={s.name}
                    working={working?.has(s.user_id)}
                    className="h-6 w-6 text-11 ring-2 ring-[var(--surface-elevated,var(--background))]"
                  />
                ))}
                {subscribers.length > 4 && (
                  <span className="flex size-6 items-center justify-center rounded-full bg-sidebar-item-hover text-10 text-muted-foreground">
                    +{subscribers.length - 4}
                  </span>
                )}
              </span>
            ) : (
              <span className="flex size-6 items-center justify-center rounded-full border border-dashed border-muted-foreground/40 text-muted-foreground">
                <Users size={12} />
              </span>
            )}
          </button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-64 p-2">
          <Input
            value={search}
            onChange={setSearch}
            size="sm"
            placeholder={t('subscribe.add_placeholder')}
            ariaLabel={t('subscribe.add_placeholder')}
          />
          <div className="mt-2 max-h-64 overflow-y-auto">
            {humans.length === 0 && bots.length === 0 && (
              <p className="px-2 py-3 text-center text-12 text-muted-foreground">{t('subscribe.no_results')}</p>
            )}
            {humans.length > 0 && (
              <>
                <div className="px-2 pb-1 pt-1.5 text-11 font-medium text-muted-foreground">{t('subscribe.members_group')}</div>
                {humans.map((m) => row(m.user_id, 'member', m.display_name || m.username))}
              </>
            )}
            {bots.length > 0 && (
              <>
                <div className="px-2 pb-1 pt-1.5 text-11 font-medium text-muted-foreground">
                  {t('subscribe.employees_group')}
                </div>
                {bots.map((e) => row(e.id, 'employee', e.name))}
              </>
            )}
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}
