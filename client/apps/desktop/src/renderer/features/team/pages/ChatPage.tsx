/**
 * 对话页（照 Multica chat-page 两栏）：左边对话列表 + 新建，右边对话窗。
 * 路由 `chat?session=<对话 id>&employee=<数字员工 id>`：只有 employee 时是新对话，第一条消息发出时才建。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router-dom';

import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';

import { teamApi } from '../api';
import { ChatThreadList, NewChatButton } from '../chat/ChatThreadList';
import { ChatWindow, type ChatProject } from '../chat/ChatWindow';
import { chatApi, type TeamChat } from '../chat/model';
import { employeeApi, type TeamEmployee } from '../employees/types';
import { useTeamEvents } from '../events';
import { teamPath, useTeamSpaceId } from '../nav';

export function ChatPage() {
  const { t } = useTranslation('teamChat');
  const spaceId = useTeamSpaceId();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const sessionId = params.get('session');
  const employeeParam = params.get('employee');
  const [chats, setChats] = useState<TeamChat[]>([]);
  const [employees, setEmployees] = useState<TeamEmployee[]>([]);
  const [projects, setProjects] = useState<ChatProject[]>([]);
  const [loaded, setLoaded] = useState(false);

  const loadChats = useCallback(() => {
    chatApi
      .list(spaceId)
      .then((list) => setChats(Array.isArray(list) ? list : []))
      .catch(() => {})
      .finally(() => setLoaded(true));
  }, [spaceId]);
  const loadEmployees = useCallback(() => {
    employeeApi.list(spaceId).then((list) => setEmployees(Array.isArray(list) ? list : [])).catch(() => {});
  }, [spaceId]);
  const loadProjects = useCallback(() => {
    teamApi
      .get<ChatProject[]>(`/team/v1/spaces/${spaceId}/projects`)
      .then((list) => setProjects(Array.isArray(list) ? list : []))
      .catch(() => {});
  }, [spaceId]);

  useEffect(() => {
    loadChats();
    loadEmployees();
    loadProjects();
  }, [loadChats, loadEmployees, loadProjects]);

  useTeamEvents((e) => {
    if (e.type === 'reset') {
      loadChats();
      loadEmployees();
      loadProjects();
    } else if (e.type.startsWith('chat:')) loadChats();
    else if (e.type.startsWith('employee:') || e.type.startsWith('member:')) {
      loadEmployees();
      loadChats();
    } else if (e.type.startsWith('project:')) loadProjects();
  });

  const active = useMemo(() => chats.find((c) => c.id === sessionId) ?? null, [chats, sessionId]);
  const employeeId = active?.employee_id ?? employeeParam;
  const employee = employees.find((e) => e.id === employeeId);
  const open = (next: { session?: string; employee?: string }) => {
    const p: Record<string, string> = {};
    if (next.session) p.session = next.session;
    if (next.employee) p.employee = next.employee;
    setParams(p);
  };

  const showWindow = Boolean(active || (employeeParam && !sessionId));

  return (
    <div className="flex h-full min-w-0 flex-1">
      <aside className="flex w-[280px] shrink-0 flex-col border-r border-[var(--border-default)]">
        {/* 导航收起时左上角按钮浮在这里，拖拽条加高到标题行高度让位 */}
        <div className="h-[max(6px,min(46px,var(--team-chrome-inset,0px)))] shrink-0" style={WINDOW_DRAG_STYLE} />
        <ChatThreadList
          chats={chats}
          activeId={active?.id ?? null}
          employees={employees}
          onSelect={(c) => open({ session: c.id, employee: c.employee_id })}
          onNew={(id) => open({ employee: id })}
          onDeleted={(id) => {
            setChats((list) => list.filter((c) => c.id !== id));
            if (id === sessionId) open({});
          }}
        />
      </aside>
      {showWindow ? (
        <ChatWindow
          key={active?.id ?? `new:${employeeParam}`}
          spaceId={spaceId}
          chat={active}
          employee={employee}
          projects={projects}
          onCreate={(projectId) =>
            chatApi.create(spaceId, { employee_id: employeeParam ?? '', project_id: projectId }).then((c) => {
              setChats((list) => [c, ...list.filter((x) => x.id !== c.id)]);
              return c;
            })
          }
          onSent={(c) => {
            if (c.id !== sessionId) open({ session: c.id, employee: c.employee_id });
            loadChats();
          }}
          onDeleted={(id) => {
            setChats((list) => list.filter((c) => c.id !== id));
            open({});
          }}
          onOpenEmployee={(id) => navigate(teamPath(spaceId, `employees/${id}`))}
        />
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 text-sm text-[var(--text-tertiary)]" style={WINDOW_DRAG_STYLE}>
          {loaded && <p>{sessionId ? t('window.notFound') : t('window.pick')}</p>}
          <div className="flex items-center gap-1" style={WINDOW_NO_DRAG_STYLE}>
            <NewChatButton employees={employees} onPick={(id) => open({ employee: id })} />
            <span>{t('list.new')}</span>
          </div>
        </div>
      )}
    </div>
  );
}
