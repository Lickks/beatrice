/**
 * 任务详情右侧的「问员工」分栏：带着这个任务私下问数字员工。Multica 是任务页右下角的浮动对话面板，
 * 这里放得下时停靠成最右一栏（左边缘可拖宽），不盖住正文；放不下（任务详情留不出 480px）时浮在右侧成抽屉
 * （宽 min(560px, 100% − 48px)，左侧阴影，不挤占任务详情）。停靠还是抽屉由任务详情页量好宽度传进来。
 * 两种形态同一种面板：实底（开壁纸也不透）+ 左边一条分隔线。
 * - 打开时接着这个任务最近一次的对话；没有就是新对话：默认员工是任务负责人（负责人是数字员工时），
 *   否则上次用过的员工，输入框右下的员工 pill 能换
 * - 第一条消息开头带上任务引用（`[UX-16 标题](mention://issue/<id>)`），员工执行时据此用 issue_get 取描述和评论；
 *   这类对话在对话页列表里标题前有任务小图标
 * - 头部：左边「新对话」，中间对话标题（单行省略），右边「在对话页打开」「关闭」；员工只在输入框的 pill 里
 */
import { Bot, Maximize2, SquarePen, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { useHorizontalResize } from '@/hooks/useHorizontalResize';
import { cn } from '@/lib/utils';

import { TeamTip } from '../components/TeamTip';
import { commentDrafts, draftKeys } from '../comments/drafts';
import type { TeamIssue } from '../issues/types';
import { teamPath, useTeamSpaceId } from '../nav';
import { ChatWindow } from './ChatWindow';
import { chatApi } from './model';
import { lastEmployee, rememberEmployee, usableEmployees, useChatData } from './useChatData';

/** 停靠时的默认宽度，也是判断放不放得下用的宽度 */
export const DOCK_WIDTH = 420;

/** 停靠和抽屉同一种面板：Solo 右侧栏的实底（开壁纸也不透），左边一条分隔线 */
const PANEL = 'flex flex-col border-l border-[var(--border-default)] bg-[var(--surface)]';

const ICON_BUTTON =
  'flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]';

export function IssueChatDock({
  issue,
  drawer,
  maxWidth,
  onClose,
}: {
  issue: TeamIssue;
  /** 放不下停靠栏：浮在右侧成抽屉 */
  drawer: boolean;
  /** 停靠时最宽多少（给任务详情留出最小宽度） */
  maxWidth: number;
  onClose: () => void;
}) {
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
    defaultWidth: DOCK_WIDTH,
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
    <TeamTip text={t('dock.close')}>
      <button type="button" aria-label={t('dock.close')} className={ICON_BUTTON} onClick={onClose}>
        <X size={15} />
      </button>
    </TeamTip>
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
          issueRef={{ id: issue.id, identifier: issue.identifier, title: issue.title, status: issue.status, status_category: issue.status_category }}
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
            commentDrafts.clear(draftKeys.chat(spaceId, id));
            startNew();
          }}
          onOpenEmployee={(id) => navigate(teamPath(spaceId, `employees/${id}`))}
          dock
          headerStart={
            <TeamTip text={t('dock.new')}>
              <button type="button" aria-label={t('dock.new')} className={ICON_BUTTON} onClick={startNew}>
                <SquarePen size={15} />
              </button>
            </TeamTip>
          }
          headerActions={
            <>
              <TeamTip text={t('dock.expand')}>
                <button
                  type="button"
                  aria-label={t('dock.expand')}
                  className={ICON_BUTTON}
                  onClick={() =>
                    navigate(`${teamPath(spaceId, 'chat')}?${chat ? `session=${chat.id}` : `employee=${employeeId ?? ''}`}`)
                  }
                >
                  <Maximize2 size={14} />
                </button>
              </TeamTip>
              {close}
            </>
          }
        />
      );
  }

  if (drawer) {
    return (
      <aside
        aria-label={t('dock.title')}
        className={cn(PANEL, 'absolute inset-y-0 right-0 z-30 w-[min(560px,calc(100%-48px))] shadow-[-12px_0_32px_-8px_rgba(0,0,0,0.18)]')}
        data-issue-chat-dock="drawer"
      >
        {body}
      </aside>
    );
  }
  return (
    <aside
      aria-label={t('dock.title')}
      className={cn(
        PANEL,
        'relative h-full shrink-0',
        isDragging && 'cursor-col-resize select-none',
      )}
      style={{ width: Math.min(width, maxWidth) }}
      data-issue-chat-dock="docked"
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
