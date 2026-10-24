/**
 * 小队详情·成员页签（照 Multica SquadMembersTab）：成员列表、队长标记、数字员工的实时状态与在办任务、
 * 角色内联编辑、设为队长、移除、添加成员。只有能管理的人看到编辑入口。
 */
import { Crown, Trash2, UserPlus } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';

import { teamPath } from '../nav';
import type { SpaceMember } from '../spaces/useSpace';
import { AddSquadMemberDialog } from './AddSquadMemberDialog';
import { SquadAvatar } from './SquadAvatar';
import type { Squad, SquadMember, SquadMemberStatus, SquadMemberType, TeamEmployeeLite } from './squadData';

const STATUS_DOT: Record<string, string> = {
  working: 'bg-[var(--accent-cta-bg)]',
  idle: 'bg-[var(--text-tertiary)]',
  archived: 'bg-[var(--warning-fg)]',
};

function RoleEditor({ role, editable, label, onSave }: {
  role: string;
  editable: boolean;
  label: string;
  onSave: (role: string) => void;
}) {
  const { t } = useTranslation('teamSquads');
  const [draft, setDraft] = useState<string | null>(null);
  if (!editable) return role ? <span className="text-12 text-muted-foreground">{role}</span> : null;
  if (draft === null) {
    return (
      <button type="button" className={cn('text-left text-12 hover:underline', role ? 'text-muted-foreground' : 'text-[var(--text-placeholder)]')}
        aria-label={label} onClick={() => setDraft(role)}>
        {role || t('members.roleEmpty')}
      </button>
    );
  }
  const commit = () => {
    if (draft.trim() !== role) onSave(draft.trim());
    setDraft(null);
  };
  return (
    <Input size="sm" autoFocus value={draft} onChange={setDraft} maxLength={256} ariaLabel={label}
      placeholder={t('members.rolePlaceholder')} onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') commit();
        if (e.key === 'Escape') setDraft(null);
      }} />
  );
}

export function SquadMembersTab({
  squad,
  members,
  statuses,
  canManage,
  spaceMembers,
  employees,
  onAdd,
  onRemove,
  onRole,
  onMakeLeader,
}: {
  squad: Squad;
  members: SquadMember[];
  statuses: SquadMemberStatus[];
  canManage: boolean;
  spaceMembers: SpaceMember[];
  /** 添加成员时可选的数字员工（已按权限过滤） */
  employees: TeamEmployeeLite[];
  onAdd: (type: SquadMemberType, id: string, role: string) => Promise<boolean>;
  onRemove: (member: SquadMember) => void;
  onRole: (member: SquadMember, role: string) => void;
  onMakeLeader: (member: SquadMember) => void;
}) {
  const { t, i18n } = useTranslation('teamSquads');
  const navigate = useNavigate();
  const [adding, setAdding] = useState(false);
  const statusOf = new Map(statuses.map((s) => [`${s.member_type}:${s.member_id}`, s]));

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <div className="flex-1">
          <h2 className="text-sm font-medium">{t('members.title')}</h2>
          <p className="text-12 text-muted-foreground">{t('members.count', { count: members.length })}</p>
        </div>
        {canManage && (
          <Button size="sm" variant="secondary" onClick={() => setAdding(true)}>
            <UserPlus size={14} className="mr-1" />
            {t('members.add')}
          </Button>
        )}
      </div>
      <ul className="flex flex-col">
        {members.map((m) => {
          const isLeader = m.member_type === 'employee' && m.member_id === squad.leader_id;
          const st = statusOf.get(`${m.member_type}:${m.member_id}`);
          return (
            <li key={`${m.member_type}:${m.member_id}`} aria-label={m.name}
              className="flex items-start gap-3 border-b border-[var(--border-default)] py-2.5 last:border-0">
              <SquadAvatar avatar={m.avatar} name={m.name} size={28} />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="truncate text-13 font-medium">{m.name}</span>
                  <span className="text-12 text-muted-foreground">{t(`memberType.${m.member_type}`)}</span>
                  {isLeader && (
                    <span className="rounded bg-[var(--surface-chip)] px-1.5 text-11">{t('members.leader')}</span>
                  )}
                  {st?.status && (
                    <span className="flex items-center gap-1 text-12 text-muted-foreground">
                      <span className={cn('inline-block size-1.5 rounded-full', STATUS_DOT[st.status])} />
                      {t(`status.${st.status}`)}
                    </span>
                  )}
                </div>
                <RoleEditor role={isLeader && m.role === 'leader' ? '' : m.role} editable={canManage}
                  label={t('members.roleLabel', { name: m.name })} onSave={(role) => onRole(m, role)} />
                {st && st.active_issues.length > 0 && (
                  <div className="mt-1 flex flex-wrap gap-x-3 text-12">
                    {st.active_issues.slice(0, 3).map((issue) => (
                      <button key={issue.issue_id} type="button" className="truncate text-[var(--text-secondary)] hover:underline"
                        onClick={() => navigate(teamPath(squad.space_id, `issues/${issue.issue_id}`))}>
                        {issue.identifier} {issue.title}
                      </button>
                    ))}
                    {st.active_issues.length > 3 && (
                      <span className="text-muted-foreground">{t('members.moreIssues', { count: st.active_issues.length - 3 })}</span>
                    )}
                  </div>
                )}
                {st?.last_active_at && (
                  <div className="text-11 text-muted-foreground">
                    {t('members.lastActive', { time: new Date(st.last_active_at).toLocaleString(i18n.language) })}
                  </div>
                )}
              </div>
              {canManage && !isLeader && (
                <div className="flex shrink-0 gap-1">
                  {m.member_type === 'employee' && st?.status !== 'archived' && (
                    <Button size="xs" variant="secondary" tone="quiet" compact title={t('members.makeLeader')}
                      aria-label={t('members.makeLeaderOf', { name: m.name })} onClick={() => onMakeLeader(m)}>
                      <Crown size={14} />
                    </Button>
                  )}
                  <Button size="xs" variant="secondary" tone="quiet" compact title={t('members.remove')}
                    aria-label={t('members.removeOf', { name: m.name })} onClick={() => onRemove(m)}>
                    <Trash2 size={14} />
                  </Button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      <AddSquadMemberDialog
        open={adding}
        onOpenChange={setAdding}
        members={spaceMembers}
        employees={employees}
        existing={new Set(members.map((m) => `${m.member_type}:${m.member_id}`))}
        onAdd={onAdd}
      />
    </div>
  );
}
