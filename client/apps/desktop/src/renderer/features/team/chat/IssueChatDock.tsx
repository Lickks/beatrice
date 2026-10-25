/**
 * 任务详情右侧的「问员工」分栏：带着这个任务私下问数字员工。Multica 是任务页右下角的浮动对话面板，
 * 这里停靠成最右一栏（左边缘可拖宽），不盖住正文和属性栏。
 * - 打开时接着这个任务最近一次的对话；没有就是新对话：默认员工是任务负责人（负责人是数字员工时），
 *   否则上次用过的员工，输入框右下的员工 pill 能换
 * - 第一条消息开头带上任务引用（`[UX-16 标题](mention://issue/<id>)`），员工执行时据此用 issue_get 取描述和评论；
 *   这类对话在对话页列表里标题前有任务小图标
 * - 头部右侧：新对话、在对话页打开、关闭
 */
import { Bot, Maximize2, SquarePen, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { useHorizontalResize } from '@/hooks/useHorizontalResize';
import { cn } from '@/lib/utils';

import type { TeamIssue } from '../issues/types';
import { teamPath, useTeamSpaceId } from '../nav';
import { ChatWindow } from './ChatWindow';
import { chatApi } from './model';
import { lastEmployee, rememberEmployee, usableEmployees, useChatData } from './useChatData';

const ICON_BUTTON =
  'flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]';

export function IssueChatDock({ issue, onClose }: { issue: TeamIssue; onClose: () => void }) {
  const { t } = useTranslation('teamChat');
  const spaceId = useTeamSpaceId();
  const navigate = useNavigate();
  const { chats, setChats, employees, employeesLoaded, projects, loaded, loadChats } = useChatData(spaceId);
  /** undefined：对话列表还没回来，还不知道要不要接着上次的对话 */
  const [chatId, setChatId] = useState<string | null | undefined>(undefined);
  const [picked, setPicked] = useState<string | null>(null);
  const [draftGen, setDraftGen] = useState(0);
  const [adopted, setAdopted] = useState<{ id: string; key: string } | null>(null);
  const { width, isDragging, handleDragStart, resetWidth } = useHorizontalResize({
    storageKey: 'team.issueChatDockWidth',
    defaultWidth: 440,
    minWidth: 360,
    maxWidth: 760,
    invert: true,
  });

  useEffect(() => {
    if (chatId !== undefined || !loaded) return;
    const last = chats
      .filter((c) => c.issue_id === issue.id && c.status === 'active')
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0];
    setChatId(last?.id ?? null);
  }, [loaded, chats, chatId, issue.id]);

  const usable = usableEmployees(employees);
  const has = (id: string | null | undefined) => Boolean(id && usable.some((e) => e.id === id));
  const remembered = lastEmployee(spaceId);
  const defaultEmployee =
    issue.assignee_type === 'employee' && has(issue.assignee_id)
      ? issue.assignee_id
      : has(remembered)
        ? remembered
        : (usable[0]?.id ?? null);
  const chat = chats.find((c) => c.id === chatId) ?? null;
  const employeeId = chat?.employee_id ?? picked ?? defaultEmployee;
  const employee = employees.find((e) => e.id === employeeId);
  const draftKey = `new:${draftGen}`;
  const windowKey = chat ? (adopted?.id === chat.id ? adopted.key : chat.id) : draftKey;

  const startNew = () => {
    setChatId(null);
    setPicked(null);
    setDraftGen((g) => g + 1);
  };
  const close = (
    <button type="button" aria-label={t('dock.close')} title={t('dock.close')} className={ICON_BUTTON} onClick={onClose}>
      <X size={15} />
    </button>
  );

  let body = null;
  if (chatId !== undefined && employeesLoaded) {
    body =
      !chat && !employee ? (
        <>
          <div className="flex h-12 shrink-0 items-center justify-end border-b border-[var(--border-default)] px-4">{close}</div>
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <Bot size={28} strokeWidth={1.6} className="text-[var(--text-secondary)]" />
            <p className="text-sm text-[var(--text-secondary)]">{t('window.noEmployees')}</p>
            <Button variant="cta" size="sm" compact onClick={() => navigate(`${teamPath(spaceId, 'employees')}?new=1`)}>
              {t('list.createEmployee')}
            </Button>
          </div>
        </>
      ) : (
        <ChatWindow
          key={windowKey}
          spaceId={spaceId}
          chat={chat}
          employee={employee}
          employees={employees}
          onPickEmployee={setPicked}
          issueRef={{ id: issue.id, identifier: issue.identifier, title: issue.title }}
          projects={projects}
          onCreate={(projectId) =>
            chatApi.create(spaceId, { employee_id: employeeId ?? '', project_id: projectId }).then((c) => {
              setAdopted({ id: c.id, key: draftKey });
              setChats((list) => [c, ...list.filter((x) => x.id !== c.id)]);
              return c;
            })
          }
          onSent={(c) => {
            rememberEmployee(spaceId, c.employee_id);
            setChatId(c.id);
            loadChats();
          }}
          onDeleted={(id) => {
            setChats((list) => list.filter((c) => c.id !== id));
            startNew();
          }}
          onOpenEmployee={(id) => navigate(teamPath(spaceId, `employees/${id}`))}
          headerActions={
            <>
              <button type="button" aria-label={t('dock.new')} title={t('dock.new')} className={ICON_BUTTON} onClick={startNew}>
                <SquarePen size={15} />
              </button>
              <button
                type="button"
                aria-label={t('dock.expand')}
                title={t('dock.expand')}
                className={ICON_BUTTON}
                onClick={() =>
                  navigate(`${teamPath(spaceId, 'chat')}?${chat ? `session=${chat.id}` : `employee=${employeeId ?? ''}`}`)
                }
              >
                <Maximize2 size={14} />
              </button>
              {close}
            </>
          }
        />
      );
  }

  return (
    <aside
      aria-label={t('dock.title')}
      className={cn(
        'team-pane relative flex h-full shrink-0 flex-col border-l border-[var(--border-default)]',
        isDragging && 'cursor-col-resize select-none',
      )}
      style={{ width }}
      data-issue-chat-dock
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={t('dock.resize')}
        className="group/handle absolute left-0 top-0 z-10 h-full w-[4px] cursor-col-resize"
        onPointerDown={handleDragStart}
        onDoubleClick={resetWidth}
      >
        <div className="absolute left-0 top-0 h-full w-px bg-transparent transition-colors group-hover/handle:bg-[var(--settings-section-desc)]" />
      </div>
      {body}
    </aside>
  );
}
