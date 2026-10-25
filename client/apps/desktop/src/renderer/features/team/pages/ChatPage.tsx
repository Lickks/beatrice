/**
 * 对话页（照 Multica chat-page 两栏）：左边对话列表 + 新建，右边对话窗。
 * 路由 `chat?session=<对话 id>&employee=<数字员工 id>`：只有 employee 时是新对话，第一条消息发出时才建。
 * 窗口窄于 1100 时只放一栏：没打开对话时是列表（标题行给窗口控制区让位），打开了是对话窗，头部「←」回到列表。
 * 空间里还没有能对话的数字员工时，主区只放一个「先创建一个数字员工」的空状态。
 */
import { Bot, MessageSquarePlus } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router-dom';

import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

import { teamApi } from '../api';
import { ChatThreadList, NewChatButton } from '../chat/ChatThreadList';
import { ChatWindow } from '../chat/ChatWindow';
import { chatApi, type ChatProject, type TeamChat } from '../chat/model';
import { employeeApi, type TeamEmployee } from '../employees/types';
import { useTeamEvents } from '../events';
import { teamPath, useTeamSpaceId } from '../nav';
import { useNarrowWindow } from '../useNarrowWindow';



export function ChatPage() {
  const { t } = useTranslation('teamChat');
  const spaceId = useTeamSpaceId();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const sessionId = params.get('session');
  const employeeParam = params.get('employee');
  const [chats, setChats] = useState<TeamChat[]>([]);
  const [employees, setEmployees] = useState<TeamEmployee[]>([]);
  const [employeesLoaded, setEmployeesLoaded] = useState(false);
  const [running, setRunning] = useState<ReadonlySet<string>>(new Set());
  const [projects, setProjects] = useState<ChatProject[]>([]);
  const [loaded, setLoaded] = useState(false);
  const narrow = useNarrowWindow();
  // 新对话发出第一条后换成真对话时沿用新对话的 key，对话窗不重挂（不闪回开场页、乐观气泡留着）；
  // 每次新开一个新对话换一代 key
  const [draftGen, setDraftGen] = useState(0);
  const [adopted, setAdopted] = useState<{ id: string; key: string } | null>(null);

  const loadChats = useCallback(() => {
    chatApi
      .list(spaceId)
      .then((list) => setChats(Array.isArray(list) ? list : []))
      .catch(() => {})
      .finally(() => setLoaded(true));
  }, [spaceId]);
  const loadEmployees = useCallback(() => {
    employeeApi
      .list(spaceId)
      .then((list) => setEmployees(Array.isArray(list) ? list : []))
      .catch(() => {})
      .finally(() => setEmployeesLoaded(true));
  }, [spaceId]);
  const loadRunning = useCallback(() => {
    chatApi
      .pendingAll(spaceId)
      .then((list) => setRunning(new Set((Array.isArray(list) ? list : []).map((r) => r.chat_id))))
      .catch(() => {});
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
    loadRunning();
  }, [loadChats, loadEmployees, loadProjects, loadRunning]);

  useTeamEvents((e) => {
    const p = (e.payload ?? {}) as Record<string, unknown>;
    if (e.type === 'reset') {
      loadChats();
      loadEmployees();
      loadProjects();
      loadRunning();
    } else if (e.type.startsWith('chat:')) {
      loadChats();
      loadRunning();
    } else if (e.type.startsWith('run:') && e.type !== 'run:message' && p.chat_id) loadRunning();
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
  const createEmployee = () => navigate(`${teamPath(spaceId, 'employees')}?new=1`);
  const startNew = (id: string) => {
    setDraftGen((g) => g + 1);
    open({ employee: id });
  };
  const draftKey = `new:${employeeParam}:${draftGen}`;
  const windowKey = active ? (adopted?.id === active.id ? adopted.key : active.id) : draftKey;
  const noEmployees = employeesLoaded && !employees.some((e) => !e.archived_at && e.can_invoke);

  return (
    <div className="flex h-full min-w-0 flex-1">
      <aside
        className={cn(
          'flex shrink-0 flex-col border-r border-[var(--border-default)]',
          narrow ? (showWindow ? 'hidden' : 'min-w-0 flex-1 border-r-0') : 'w-[280px]',
        )}
      >
        {/* 导航收起时左上角按钮浮在这里，拖拽条加高到标题行高度让位 */}
        <div className="h-[max(6px,min(46px,var(--team-chrome-inset,0px)))] shrink-0" style={WINDOW_DRAG_STYLE} />
        <ChatThreadList
          chats={chats}
          activeId={active?.id ?? null}
          employees={employees}
          employeesLoaded={employeesLoaded}
          running={running}
          onSelect={(c) => open({ session: c.id, employee: c.employee_id })}
          onNew={startNew}
          onCreateEmployee={createEmployee}
          windowInset={narrow && window.electronAPI?.platform !== 'darwin'}
          onDeleted={(id) => {
            setChats((list) => list.filter((c) => c.id !== id));
            if (id === sessionId) open({});
          }}
        />
      </aside>
      {showWindow ? (
        <ChatWindow
          key={windowKey}
          spaceId={spaceId}
          chat={active}
          employee={employee}
          projects={projects}
          onCreate={(projectId) =>
            chatApi.create(spaceId, { employee_id: employeeParam ?? '', project_id: projectId }).then((c) => {
              setAdopted({ id: c.id, key: draftKey });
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
          onBack={narrow ? () => open({}) : undefined}
        />
      ) : narrow ? null : (
        <div className="flex min-w-0 flex-1 items-center justify-center p-6" style={WINDOW_DRAG_STYLE}>
          {/* 空态放在实底卡片上（开壁纸也看得清） */}
          {loaded && (
            <div
              className="flex w-full max-w-sm flex-col items-center gap-3 rounded-[12px] border border-[var(--chat-input-border)] bg-[var(--chat-input-bg)] px-6 py-8 text-center"
              style={WINDOW_NO_DRAG_STYLE}
              data-chat-main-empty
            >
              {noEmployees && !sessionId ? (
                <>
                  <Bot size={28} strokeWidth={1.6} className="text-[var(--text-secondary)]" />
                  <p className="text-sm text-[var(--text-secondary)]">{t('window.noEmployees')}</p>
                  <Button variant="cta" size="sm" compact onClick={createEmployee}>
                    {t('list.createEmployee')}
                  </Button>
                </>
              ) : (
                <>
                  <MessageSquarePlus size={28} strokeWidth={1.6} className="text-[var(--text-secondary)]" />
                  <p className="text-sm text-[var(--text-secondary)]">{sessionId ? t('window.notFound') : t('window.pick')}</p>
                  <NewChatButton
                    employees={employees}
                    loaded={employeesLoaded}
                    onPick={startNew}
                    onCreateEmployee={createEmployee}
                    trigger={
                      <Button variant="cta" size="sm" compact>
                        {t('list.new')}
                      </Button>
                    }
                  />
                </>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
