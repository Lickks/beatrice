/**
 * 对话窗（照 Multica chat-window）：头部两行（第一行标题，点一下原地改名；第二行「数字员工 · 简介」）+「···」→ 消息列表（虚拟滚动，只画看得见的前后一屏；
 * 消息、在跑 / 排队、待恢复输入都是 react-query 缓存（query/chatDetail.ts），实时事件由 query/chatSync.ts 写进去；
 * 切到 / 打开一个对话先铺骨架，历史回来才画内容；滚到顶自动补更早的消息；回复上方「已工作 Ns ›」就地展开步骤、
 * 回复下方「回复用时 Ns」+ 复制；运行中是工作组实时预览 + 阶段（「查看详情」跑完后在「已工作」里），用户没往上翻就一直贴底）→ 排在后面的消息
 * → 输入框（ChatComposer：富文本编辑器，@ 提及、/ 选技能，粘贴 / 拖入 /「+」的文件都进输入框上方的待发条，另有项目上下文、发送 / 停止；不能发送的原因写在占位里）。
 * 发送时输入框立刻清空、先放上自己的气泡（气泡按 Markdown 渲染：提及 / 技能是 chip；图片成一组、文件成一组，在气泡上方靠右，照 Solo 的用户消息）。
 * 输入框的文字和附件按对话各存一份草稿（comments/drafts.ts，本机 localStorage），切走再回来还在，发出后清掉；服务端退回的文字另外拼在草稿前面。
 * 排在后面的消息每行有「引导」：服务端把它提到队首，再取消当前这一轮，下一个领取的就是它（两个引擎同一条路，不往运行中的一轮里注入）。
 * 还没发过消息时照 Solo 新会话：头像和说明、居中的输入框、下面一列开场建议，点了只填进输入框；能改这个员工的人
 * 在建议下面多一个「自定义开场建议」，点了到员工「设置」页签的开场建议（照 Multica chat-empty-state）。
 * 取消一轮还没产出内容的运行（点停止、别处取消、排队时被取消），那条消息回到输入框（Multica draft restore）：服务端留着待恢复记录，
 * 打开对话、收到 chat:done、点停止时取回，放进输入框后再删掉记录，所以切走或断线期间被取消的也不会丢。
 * 第一条消息前输入框右下的员工 pill 能换员工；带着任务问员工时第一条消息开头带上任务引用，气泡里画成任务 chip。
 * 失败的一轮是和任务页同一张失败卡片（RunFailureNotice）：原因人话 + 处理建议，报错原文收在「错误详情」里；最后一条失败时带「重试」，
 * 额度 / 模型这类重试没用的错误主按钮换成「换模型分组」（能改这个员工时）或「复制给管理员」。
 * 每轮正常回复之后，空输入框里用灰字显示服务端预测的下一句话（照 Solo 的输入框推荐，开关共用）：按 Tab 或点右侧「Tab」填进输入框，不自动发送。
 * 对话页和任务页「问员工」分栏都用它。分栏（dock）里头部只有「新对话」、标题（单行省略、不能点着改名）和右侧的「在对话页打开 / 关闭」，
 * 员工只在输入框的 pill 里出现（不带引擎名）。
 */
import { parseTeamProcessMediaUrl, teamProcessMediaUrl } from '@cindy/maker-shared/tool-process-media';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, Bot, MoreHorizontal, Pencil, Settings2, X } from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { MessageStream, type ConversationStreamContract } from '@/components/chat/MessageStream';
import { conversationMessages, conversationTurnChangeSets, isConversationMetadataReply, useTeamConversation } from './useTeamConversation';
import { TeamConversationInteractions } from './TeamConversationInteractions';
import { TeamConversationActions } from './TeamConversationActions';
import { TeamConversationMedia } from './TeamConversationMedia';
import { ReviewTabBody } from '@/features/right-sidebar/plugins/review/ReviewTabBody';
import type { ReviewState } from '@/features/right-sidebar/plugins/review';

import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { usePromptRecommendationPreference } from '@/hooks/usePromptRecommendationPreference';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { TeamTip } from '../components/TeamTip';
import { decodeTeamError } from '../api';
import { commentDrafts, draftKeys, useCommentDraft } from '../comments/drafts';
import { MentionChip } from '../comments/MentionChip';
import { Skeleton } from '../components/LoadStates';
import { EmployeeAvatar } from '../employees/EmployeeAvatar';
import type { TeamEmployee } from '../employees/types';
import { AttachmentCards, PreviewSequenceProvider, type UploadedBlob } from '../issues/attachments';
import { isThumbnailable } from '../issues/previewKind';
import { RunTranscriptDialog } from '../issues/detail/ExecutionLog';
import { RunFailureNotice, useFailure } from '../issues/detail/RunFailureNotice';
import type { TeamRun } from '../issues/types';
import { EmployeeHoverCard } from '../members/MemberBits';
import { teamPath } from '../nav';
import { teamQueryClient } from '../query/client';
import { chatDetailKeys, chatMessagesOptions, chatPendingOptions, chatRestoresOptions, type ChatMessagesData } from '../query/chatDetail';
import { appendMessage } from '../query/chatSync';
import { ChatComposer } from './ChatComposer';
import { ChatActionsMenu, RenameInput } from './ChatMenu';
import { LiveStatus, ReplyFooter, ReplyMarkdown, ReplySteps } from './ChatRunSteps';
import { StarterList, useShownStarters } from './StarterList';
import {
  chatApi,
  splitIssueRef,
  toPreview,
  withIssueRef,
  type ChatMessage,
  type ChatPending,
  type ChatProject,
  type IssueRef,
  type TeamChat,
} from './model';
import { usableEmployees } from './useChatData';

const NO_MESSAGES: ChatMessage[] = [];

/** 滚动列表里的一行：消息、刚发出的乐观气泡、正在跑的一轮的实时步骤 */
type Row = { kind: 'msg'; m: ChatMessage } | { kind: 'optimistic'; m: ChatMessage } | { kind: 'live'; runId: string };

/**
 * 行的 key：回复和它的实时步骤共用 `run:<runId>`——跑完时实时那一行换成落库的回复，同一个 key 留在原位，不重挂、不跳；
 * 用户消息也带 run_id，所以只有回复按 run 算
 */
export const chatRowKey = (_index: number, row: Row) =>
  row.kind === 'live' ? `run:${row.runId}` : row.kind === 'optimistic' ? 'optimistic' : row.m.role === 'assistant' && row.m.run_id ? `run:${row.m.run_id}` : `msg:${row.m.id}`;

/** 刚发出的那条先写进缓存（新对话还没有缓存时用它起一份），随后的重取会校正 */
function appendLocal(chatId: string, message: ChatMessage) {
  teamQueryClient.setQueryData<ChatMessagesData>(chatDetailKeys.messages(chatId), (prev) =>
    appendMessage(prev ?? { messages: [], cursor: null }, message),
  );
}

const MessageBubble = memo(function MessageBubble({
  m,
  who,
  onDetails,
  onRetry,
}: {
  m: ChatMessage;
  /** 回这条的数字员工：失败卡片按能不能改它给「换模型分组」或「复制给管理员」 */
  who?: { id: string; name: string; canManage: boolean };
  onDetails: (runId: string) => void;
  /** 最后一条是失败回复、没有在跑的一轮时给：重跑这一轮（引用要稳定，气泡的 memo 才挡得住打字时的整窗重渲染） */
  onRetry?: (runId: string) => void;
}) {
  const { t } = useTranslation('teamChat');
  const failure = useFailure();
  if (m.role === 'user') {
    // Solo 的用户气泡：实底卡片、细边框、12px 圆角、15px 正文；开头的任务引用画成气泡上方的任务 chip
    const { ref, text } = splitIssueRef(m.content);
    const images = m.attachments.filter(isThumbnailable);
    const files = m.attachments.filter((a) => !isThumbnailable(a));
    return (
      <div className="flex justify-end" data-message-id={m.id} data-role="user">
        <div className="flex max-w-[min(488px,85%)] flex-col items-end gap-2">
          {ref && (
            <span className="max-w-full truncate text-13" data-chat-issue-ref={ref.id}>
              <MentionChip kind="issue" id={ref.id} label={ref.label} />
            </span>
          )}
          {/* 照 Solo 的用户消息：图片成一组、文件成一组，都在文字气泡上方靠右（AttachmentCards 自带的上边距和左对齐在这里去掉） */}
          {images.length > 0 && (
            <div className="max-w-full [&>div]:mt-0 [&>div]:justify-end" data-user-images>
              <AttachmentCards attachments={images} />
            </div>
          )}
          {files.length > 0 && (
            <div className="max-w-full [&>div]:mt-0 [&>div]:justify-end" data-user-files>
              <AttachmentCards attachments={files} />
            </div>
          )}
          <div className="min-w-0 max-w-full rounded-xl border border-[var(--msg-user-border)] bg-[var(--msg-user-bg)] px-4 py-3 text-15 leading-[1.6] text-[var(--msg-user-text)] [overflow-wrap:anywhere]">
            <ReplyMarkdown content={text} />
          </div>
        </div>
      </div>
    );
  }
  const failed = Boolean(m.failure_reason);
  const stopped = m.content === 'Stopped.';
  const f = failed ? failure(m.failure_reason, m.content) : null;
  return (
    <div className="group/reply flex min-w-0 flex-col gap-2" data-message-id={m.id} data-role="assistant">
      {m.run_id && (
        <ReplySteps runId={m.run_id} durationMs={m.elapsed_ms ?? undefined} reply={m.content} failed={failed} onDetails={onDetails} />
      )}
      {f ? (
        <RunFailureNotice
          data-chat-failure={m.failure_reason}
          reason={m.failure_reason}
          raw={m.content}
          runId={m.run_id}
          employee={{ id: who?.id ?? '', name: who?.name ?? '' }}
          canManage={who?.canManage ?? false}
          message={`${t('failure.generic')} · ${f.label}`}
          onRetry={onRetry && m.run_id ? () => onRetry(m.run_id!) : undefined}
        />
      ) : stopped ? (
        <p className="text-13 text-[var(--text-tertiary)]">{t('message.stopped')}</p>
      ) : (
        <ReplyMarkdown content={m.content} />
      )}
      <AttachmentCards attachments={m.attachments} />
      {!stopped && !failed && <ReplyFooter elapsedMs={m.elapsed_ms} text={m.content} />}
    </div>
  );
});

/** 输入框：草稿订阅在这一层，打字只重渲染它自己，不牵动上面的整串消息 */
function DraftChatComposer({
  draftKey,
  ...props
}: Omit<ComponentProps<typeof ChatComposer>, 'value' | 'attachments'> & { draftKey: string }) {
  const draft = useCommentDraft(draftKey);
  return <ChatComposer {...props} value={draft.content} attachments={draft.attachments} />;
}

/** 切到 / 打开一个对话、历史还没回来时的占位（照 Multica ChatMessageSkeleton：左边三行、右边一个气泡、再三行） */
function ChatMessageSkeleton() {
  const { t } = useTranslation('team');
  return (
    <div role="status" aria-label={t('state.loading')} data-chat-skeleton className="flex flex-col gap-5">
      <div className="flex flex-col gap-2">
        <Skeleton className="h-3.5 w-3/4" />
        <Skeleton className="h-3.5 w-full" />
        <Skeleton className="h-3.5 w-1/2" />
      </div>
      <div className="flex justify-end">
        <Skeleton className="h-10 w-2/5 rounded-xl" />
      </div>
      <div className="flex flex-col gap-2">
        <Skeleton className="h-3.5 w-2/3" />
        <Skeleton className="h-3.5 w-5/6" />
        <Skeleton className="h-3.5 w-1/3" />
      </div>
    </div>
  );
}

/** 已放进输入框的待恢复记录（放之前先记，事件和停止同时取到也只放一次；窗口重挂也不重放） */
const appliedRestores = new Set<string>();

export function ChatWindow({
  spaceId,
  chat,
  employee,
  employees,
  onPickEmployee,
  issueRef,
  projects,
  onCreate,
  onSent,
  onDeleted,
  onArchived,
  onOpenEmployee,
  onBack,
  dock = false,
  newDraftId,
  windowChrome = true,
  headerStart,
  headerActions,
}: {
  spaceId: string;
  chat: TeamChat | null;
  employee: TeamEmployee | undefined;
  employees: TeamEmployee[];
  /** 还没有对话（新对话）时，输入框右下的员工 pill 换员工 */
  onPickEmployee: (employeeId: string) => void;
  /** 带着任务问员工：第一条消息开头带上这个任务的引用 */
  issueRef?: IssueRef;
  projects: ChatProject[];
  /** 还没有对话时（新建）第一条消息发送前建对话 */
  onCreate: (projectId: string | null) => Promise<TeamChat>;
  onSent: (chat: TeamChat) => void;
  onDeleted: (chatId: string) => void;
  /** 头部菜单归档了这个对话（归档后调用）；分栏里没有列表可切，不给 */
  onArchived?: (chat: TeamChat) => void;
  onOpenEmployee: (employeeId: string) => void;
  /** 窄窗口里对话列表收起时，头部的「返回对话列表」 */
  onBack?: () => void;
  /** 任务页「问员工」分栏：头部只放标题和 headerStart / headerActions，员工 pill 不带引擎名 */
  dock?: boolean;
  /** 分栏里新对话的草稿存哪份；缺省是任务页分栏的 `new:dock`。右下角浮动对话传自己的，不和任务页分栏串草稿 */
  newDraftId?: string;
  /** 头部贴着窗口右上角（要给窗口按钮让位、能拖动窗口）。浮在页面中间的面板传 false */
  windowChrome?: boolean;
  /** 分栏头部标题左边的按钮（新对话） */
  headerStart?: ReactNode;
  /** 头部最右侧的附加按钮（分栏的在对话页打开 / 关闭） */
  headerActions?: ReactNode;
}) {
  const { t } = useTranslation('teamChat');
  const navigate = useNavigate();
  const chatId = chat?.id ?? null;
  const messagesQuery = useQuery(chatMessagesOptions(chatId ?? ''), teamQueryClient);
  const pendingQuery = useQuery(chatPendingOptions(chatId ?? ''), teamQueryClient);
  const restoresQuery = useQuery(chatRestoresOptions(chatId ?? ''), teamQueryClient);
  const messages = messagesQuery.data?.messages ?? NO_MESSAGES;
  const cursor = messagesQuery.data?.cursor ?? null;
  const pending: ChatPending | null = (chatId ? pendingQuery.data : null) ?? null;
  // 输入框草稿按对话存（新对话一份、任务页分栏的新对话一份）；对话 id 在第一条消息发出时才有，所以写入始终跟着当前的 key
  const draftKey = draftKeys.chat(spaceId, chatId ?? (dock ? (newDraftId ?? 'new:dock') : 'new'));
  const draftKeyRef = useRef(draftKey);
  draftKeyRef.current = draftKey;
  const setInput = useCallback((v: string | ((prev: string) => string)) => {
    const key = draftKeyRef.current;
    commentDrafts.setContent(key, typeof v === 'function' ? v(commentDrafts.get(key).content) : v);
  }, []);
  const setAttachments = useCallback((v: UploadedBlob[] | ((prev: UploadedBlob[]) => UploadedBlob[])) => {
    const key = draftKeyRef.current;
    commentDrafts.setAttachments(key, typeof v === 'function' ? v(commentDrafts.get(key).attachments) : v);
  }, []);
  const [sending, setSending] = useState(false);
  const [focusRequest, setFocusRequest] = useState(0);
  const [error, setError] = useState<string | null>(null);
  /** 第一条消息前建好、但这条没发出去的对话：重试复用它，不再建一个（对话窗换 key 就是新实例，自然清空） */
  const createdChat = useRef<TeamChat | null>(null);
  const [draftProject, setDraftProject] = useState<string | null>(null);
  const [transcript, setTranscript] = useState<TeamRun | null>(null);
  const [renaming, setRenaming] = useState(false);
  /** 刚发出、服务端还没回的那条（乐观气泡） */
  const [optimistic, setOptimistic] = useState<string | null>(null);
  const [ref, setRef] = useState<IssueRef | null>(issueRef ?? null);
  const scroller = useRef<HTMLDivElement | null>(null);
  /** Virtuoso 的滚动容器（customScrollParent 要元素本身，不是 ref） */
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  const setScroller = useCallback((el: HTMLDivElement | null) => {
    scroller.current = el;
    setScrollEl(el);
  }, []);
  /** 用户没往上翻：内容长高（新消息、实时步骤）时贴底 */
  const stuck = useRef(true);
  const headRun = pending?.run_id ?? null;
  const [loadingOlder, setLoadingOlder] = useState(false);
  const olderBusy = useRef(false);

  /** 重取最新一页消息 / 这个对话在跑的和排队的；返回的 promise 在重取完成后落地 */
  const loadMessages = useCallback(
    () => (chatId ? teamQueryClient.invalidateQueries({ queryKey: chatDetailKeys.messages(chatId) }) : Promise.resolve()),
    [chatId],
  );
  const loadPending = useCallback(() => {
    if (chatId) void teamQueryClient.invalidateQueries({ queryKey: chatDetailKeys.pending(chatId) });
  }, [chatId]);
  const reload = useCallback(() => {
    void loadMessages();
    loadPending();
  }, [loadMessages, loadPending]);
  const loadRestores = useCallback(() => {
    if (chatId) void teamQueryClient.invalidateQueries({ queryKey: chatDetailKeys.restores(chatId) });
  }, [chatId]);

  // 取消息失败：派生显示（操作失败的 error 优先），重取成功后自己消失
  const loadError = messagesQuery.error ? decodeTeamError(messagesQuery.error).message : null;

  const restores = restoresQuery.data;
  useEffect(() => {
    if (!chatId || !restores) return;
    for (const r of restores) {
      if (appliedRestores.has(r.id)) continue;
      appliedRestores.add(r.id);
      setInput((prev) => (prev.trim() ? `${r.content}\n\n${prev}` : r.content));
      void (async () => {
        try {
          await chatApi.consumeDraftRestore(chatId, r.id);
          // 服务端记录已删：缓存里也摘掉，切走再回来（缓存还在）不会再放一遍
          teamQueryClient.setQueryData<typeof restores>(chatDetailKeys.restores(chatId), (prev) => prev?.filter((x) => x.id !== r.id));
        } catch {
          /* 删不掉就下次打开再取到，appliedRestores 挡着不重复放 */
        }
      })();
    }
  }, [chatId, restores, setInput]);

  useEffect(() => {
    if (chatId && chat?.has_unread) void chatApi.read(chatId).catch(() => {});
  }, [chatId, chat?.has_unread]);


  // 翻附件的顺序：对话里每条消息的附件，按消息先后
  const attachmentSequence = useMemo(() => messages.flatMap((m) => m.attachments), [messages]);
  const showSkeleton = Boolean(chatId) && messagesQuery.isPending && !optimistic;
  const empty = !showSkeleton && messages.length === 0 && !headRun && !optimistic;
  /** 任务引用只跟着第一条消息走 */
  const firstRef = empty ? ref : null;
  useEffect(() => {
    const el = scrollEl;
    const content = el?.firstElementChild;
    if (!el || !content || typeof ResizeObserver === 'undefined') return;
    const follow = new ResizeObserver(() => {
      if (stuck.current) el.scrollTop = el.scrollHeight;
    });
    follow.observe(el);
    follow.observe(content);
    return () => follow.disconnect();
  }, [scrollEl, showSkeleton]);

  const native = useTeamConversation(chatId);
  const runMessages: never[] = [];
  /** 滚到顶自动补更早的一页（照 Multica startReached）；同一时刻只补一页 */
  const loadOlder = async () => {
    if (!chatId || !cursor || olderBusy.current) return;
    olderBusy.current = true;
    setLoadingOlder(true);
    try {
      const page = await chatApi.messages(chatId, cursor);
      teamQueryClient.setQueryData<ChatMessagesData>(chatDetailKeys.messages(chatId), (prev) =>
        prev ? { messages: [...page.messages, ...prev.messages], cursor: page.has_more ? page.next_cursor : null } : prev,
      );
    } catch (e) {
      toast.error(decodeTeamError(e).message);
    } finally {
      olderBusy.current = false;
      setLoadingOlder(false);
    }
  };
  // 一页消息还撑不满窗口（不会触发滚动）时接着补，直到能滚动或补完
  useEffect(() => {
    const el = scroller.current;
    if (cursor && !showSkeleton && el && el.scrollHeight > 0 && el.scrollHeight <= el.clientHeight) void loadOlder();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cursor, messages, showSkeleton]);

  const blocked = chat
    ? chat.status === 'archived'
      ? 'archived'
      : chat.employee_archived
        ? 'employeeArchived'
        : !chat.can_invoke
          ? 'noAccess'
          : null
    : !employee
      ? 'noEmployee'
      : employee.archived_at
        ? 'employeeArchived'
        : employee.can_invoke === false
          ? 'noAccess'
          : null;

  const restore = (contents: string[]) => {
    const text = contents.filter(Boolean).join('\n\n');
    if (text) setInput((prev) => (prev.trim() ? `${text}\n\n${prev}` : text));
  };

  const send = async () => {
    const draft = commentDrafts.get(draftKeyRef.current);
    const content = draft.content.trim();
    if (!content || sending || blocked) return;
    const body = firstRef ? withIssueRef(firstRef, content) : content;
    const files = draft.attachments;
    setSending(true);
    setInput('');
    setAttachments([]);
    setError(null);
    stuck.current = true;
    // 有一轮在跑时这条会进「排队中的消息」，不放气泡
    if (!headRun) setOptimistic(body);
    try {
      if (createdChat.current && createdChat.current.employee_id !== employee?.id) createdChat.current = null;
      const target = chat ?? createdChat.current ?? (createdChat.current = await onCreate(draftProject));
      const res = await chatApi.send(
        target.id,
        body,
        files.map((a) => a.id),
      );
      if (!res.queued) appendLocal(target.id, res.message);
      void teamQueryClient.invalidateQueries({ queryKey: chatDetailKeys.messages(target.id) });
      if (chat) loadPending();
      createdChat.current = null;
      onSent(target);
    } catch (e) {
      setError(decodeTeamError(e).message);
      restore([content]);
      setAttachments((now) => [...files, ...now]);
    } finally {
      setOptimistic(null);
      setSending(false);
    }
  };

  const stop = async () => {
    if (!headRun) return;
    try {
      await chatApi.stop(headRun);
      await loadMessages();
      loadPending();
      loadRestores();
    } catch (e) {
      setError(decodeTeamError(e).message);
    }
  };

  const unqueue = async (runId: string | undefined, edit: boolean) => {
    if (!chatId) return;
    try {
      const { cancelled } = await chatApi.cancelQueued(chatId, runId);
      if (edit) restore(cancelled.map((c) => c.content));
      reload();
    } catch (e) {
      setError(decodeTeamError(e).message);
    }
  };

  /** 「引导」：服务端把这条排队消息提到队首并告诉我当前该停哪一轮，停掉它，下一个领取的就是这条 */
  const steer = async (runId: string) => {
    if (!chatId) return;
    try {
      const { active_run_id } = await chatApi.prioritizeQueued(chatId, runId);
      await chatApi.stop(active_run_id).catch(() => {}); // 那一轮刚好自己结束了也没关系，这条照样是下一个
      await loadMessages();
      loadPending();
      loadRestores();
    } catch {
      toast.error(t('queue.steerFailed'));
      reload();
    }
  };

  const retry = useCallback(
    async (runId: string) => {
      setError(null);
      stuck.current = true;
      try {
        await chatApi.retry(runId);
        loadPending();
      } catch (e) {
        setError(decodeTeamError(e).message);
      }
    },
    [loadPending],
  );

  const { enabled: predictionEnabled } = usePromptRecommendationPreference();
  const lastMessage = messages[messages.length - 1];
  const prediction =
    predictionEnabled && !headRun && !optimistic && lastMessage?.role === 'assistant' && !lastMessage.failure_reason
      ? (lastMessage.quick_actions?.[0]?.prompt ?? null)
      : null;

  const act = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (e) {
      toast.error(decodeTeamError(e).message);
    }
  };

  const projectId = chat ? chat.project_id : draftProject;
  const setProject = (next: string | null) => {
    if (!chat) setDraftProject(next);
    else void act(() => chatApi.update(chat.id, { project_id: next }));
  };
  const name = chat?.employee_name ?? employee?.name ?? '';
  const avatar = chat?.employee_avatar ?? employee?.avatar ?? '';
  const empId = chat?.employee_id ?? employee?.id;
  const { starters: shownStarters } = useShownStarters(employee?.starters);
  const openDetails = useCallback(
    (runId: string) =>
      setTranscript({
        id: runId,
        employee_name: name,
        status: 'running',
        created_at: '',
      } as unknown as TeamRun),
    [name],
  );
  const who = useMemo(
    () => (empId ? { id: empId, name, canManage: Boolean(employee?.can_manage) } : undefined),
    [empId, name, employee?.can_manage],
  );
  const title = chat ? chat.title || t('untitled') : t('window.newChat');

  const optimisticMessage = useMemo<ChatMessage | null>(
    () =>
      optimistic
        ? { id: 'optimistic', chat_id: chatId ?? '', role: 'user', content: optimistic, run_id: null, failure_reason: null, elapsed_ms: null, created_at: '', attachments: [], quick_actions: [] }
        : null,
    [optimistic, chatId],
  );
  const [turnReview, setTurnReview] = useState<ReviewState | null>(null);
  const turnChangeSets = useMemo(() => conversationTurnChangeSets(native, messages), [native.turnChangeSets, messages]);
  const [filePreview, setFilePreview] = useState<string | null>(null);
  const streamMessages = useMemo(() => conversationMessages(native, [...messages, ...(optimisticMessage ? [optimisticMessage] : [])], [headRun, ...(pending?.queued.map((entry) => entry.run_id) ?? [])].filter((id): id is string => Boolean(id))), [native.state, native.events, native.visibleRunIds, native.visibilityAuthoritative, native.loaded, messages, optimisticMessage, headRun, pending]);
  const canRetryLast = !headRun && !blocked;
  const mediaUrl = (url: string) => {
    const processMedia = parseTeamProcessMediaUrl(url);
    if (processMedia) return url;
    const mapped = native.media.find((entry) => entry.sourcePath === url);
    return mapped?.blobId ? `attachment://${mapped.blobId}` : mapped?.path && chatId ? teamProcessMediaUrl(chatId, mapped.path) : url;
  };
  const conversation = useMemo<ConversationStreamContract>(() => ({
    scrollParent: scrollEl,
    turnChangeSets,
    turnChangeActions: {
      openReview: (summary, selectedDiffId) => {
        const detail = turnChangeSets.find((entry) => entry.id === summary.id);
        if (!detail) return;
        const descriptor = { kind: 'turn-set' as const, changeSetIds: [detail.id], targetSessionId: detail.sessionId };
        setTurnReview({ descriptor, messageSnapshot: descriptor, jumpTarget: { diffId: selectedDiffId ?? null, path: null, nonce: Date.now() }, diffsExpanded: true, diffViewMode: 'unified', fileTreeVisible: false, wordWrap: false, wordDiff: false, hideWhitespace: false, richMarkdownPreview: false, branchBaseRef: null });
      },
    },
    renderMessage: (message) => {
      const exactMeta = messages.find((row) => row.id === message.clientId);
      const nativeRunId = native.messageRuns[message.clientId];
      const lastNativeReply = nativeRunId ? native.state?.messages.findLast((entry) => isConversationMetadataReply(entry) && native.messageRuns[entry.clientId] === nativeRunId) : undefined;
      const meta = exactMeta ?? (message.role === 'assistant' && lastNativeReply?.clientId === message.clientId ? messages.find((row) => row.role === 'assistant' && row.run_id === nativeRunId && !row.failure_reason) : undefined);
      if (message.role === 'user' || message.role === 'assistant' || message.role === 'error') {
        const row: ChatMessage = meta ? { ...meta, id: message.clientId, content: nativeRunId || (meta.run_id && native.events.some((entry) => entry.runId === meta.run_id)) ? message.content || (meta.content === 'Stopped.' ? meta.content : '') : meta.content } : { id: message.clientId, chat_id: chatId ?? '', role: message.role === 'user' ? 'user' : 'assistant', content: message.content, created_at: message.createdAt ?? '', run_id: null, failure_reason: message.role === 'error' ? message.errorReason ?? 'unknown' : null, elapsed_ms: null, attachments: [], quick_actions: [] };
        const runId = meta?.run_id ?? native.messageRuns[message.clientId];
        const anchor = native.anchors.find((entry) => entry.clientId === message.clientId) ?? (message.role === 'user' ? native.anchors.find((entry) => entry.kind === 'user' && entry.runId === runId) : undefined);
        const nativeRow = meta && message.role !== 'user' && runId && native.events.some((entry) => entry.runId === runId);
        const bubble = nativeRow ? { ...row, run_id: null } : row;
        return <div className="flex flex-col gap-2"><MessageBubble m={bubble} who={who} onDetails={openDetails} onRetry={meta === lastMessage && row.failure_reason && canRetryLast ? retry : undefined} />{chatId && anchor?.sessionId && <TeamConversationActions chatId={chatId} role={message.role} anchor={anchor} revision={native.revision} content={message.content} onChanged={native.refresh} onFork={(target) => navigate(`${teamPath(spaceId, 'chat')}?session=${encodeURIComponent(target)}`)} />}</div>;
      }
      if (message.role === 'plan_review') return <ReplyMarkdown content={message.planReviewPlan ?? ''} />;
      if (message.role === 'ask_user' && message.askUserStatus === 'answered') return <ReplyMarkdown content={message.askUserQuestions?.map((question) => `${question.question}\n\n${message.askUserAnswers?.[question.question] ?? ''}`).join('\n\n') ?? message.content} />;
      return null;
    },
    toolPresentation: {
      renderContent: (content) => <ReplyMarkdown content={content} />,
      renderMedia: (url, kind) => <TeamConversationMedia chatId={chatId ?? ''} url={mediaUrl(url)} kind={kind} />,
      onOpenFile: (path) => setFilePreview(mediaUrl(path)),
    },
  }), [turnChangeSets, messages, who, openDetails, lastMessage, canRetryLast, retry, chatId, scrollEl, native.anchors, native.revision, native.messageRuns, native.events, native.refresh, native.media, navigate, spaceId, headRun]);

  const composer = (
    <DraftChatComposer
      draftKey={draftKey}
      spaceId={spaceId}
      onChange={setInput}
      focusRequest={focusRequest}
      prediction={prediction}
      onAttachments={setAttachments}
      name={name}
      avatar={avatar}
      compact={dock}
      employeeId={empId}
      employees={usableEmployees(employees)}
      onPickEmployee={chat ? undefined : onPickEmployee}
      issueRef={firstRef}
      onRemoveIssueRef={() => setRef(null)}
      menuSide={empty ? 'bottom' : 'top'}
      tall={empty}
      disabled={Boolean(blocked)}
      disabledText={blocked ? t(`blocked.${blocked}`, { name }) : undefined}
      action={
        blocked === 'archived' && chat ? (
          <Button variant="cta" size="sm" compact onClick={() => void act(() => chatApi.archive(chat.id, false))}>
            {t('menu.unarchive')}
          </Button>
        ) : undefined
      }
      running={Boolean(headRun)}
      sending={sending}
      error={error ?? loadError}
      projects={projects}
      projectId={projectId}
      onProject={setProject}
      onSend={() => void send()}
      onStop={() => void stop()}
      autoFocus={!blocked}
    />
  );

  return (
    <div className="flex h-full min-w-0 flex-1 flex-col">
      <header
        className={cn(
          'flex h-12 shrink-0 items-center gap-2 border-b border-[var(--border-default)] px-4',
          windowChrome && window.electronAPI?.platform !== 'darwin' && 'pr-36',
        )}
        style={windowChrome ? WINDOW_DRAG_STYLE : undefined}
      >
        {onBack && (
          <TeamTip text={t('list.back')}>
            <button
              type="button"
              aria-label={t('list.back')}
              style={WINDOW_NO_DRAG_STYLE}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
              onClick={onBack}
            >
              <ArrowLeft size={15} />
            </button>
          </TeamTip>
        )}
        {dock ? (
          <>
            {headerStart && (
              <div className="flex shrink-0 items-center" style={WINDOW_NO_DRAG_STYLE}>
                {headerStart}
              </div>
            )}
            <span className="min-w-0 flex-1 truncate text-sm font-medium" title={title} data-chat-title>
              {title}
            </span>
          </>
        ) : (
          <>
            {empId ? <EmployeeHoverCard employeeId={empId}><EmployeeAvatar avatar={avatar} name={name} size={24} /></EmployeeHoverCard> : <Bot size={18} />}
            {/* 两行：标题（点一下原地改名）+「数字员工 · 简介」（点员工名去员工详情），「···」在右边 */}
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <div className="flex min-w-0 flex-1 flex-col justify-center">
                {renaming && chat ? (
                  <RenameInput
                    className="w-full"
                    initial={chat.title}
                    onDone={(next) => {
                      setRenaming(false);
                      if (next) void act(() => chatApi.update(chat.id, { title: next }));
                    }}
                  />
                ) : chat ? (
                  <TeamTip
                    text={
                      <>
                        {title}
                        <br />
                        {t('window.renameHint')}
                      </>
                    }
                    side="bottom"
                    align="start"
                  >
                    <button
                      type="button"
                      style={WINDOW_NO_DRAG_STYLE}
                      className="min-w-0 max-w-full self-start truncate rounded text-left text-sm font-medium hover:bg-[var(--surface-hover)]"
                      onClick={() => setRenaming(true)}
                      data-chat-title
                    >
                      {title}
                    </button>
                  </TeamTip>
                ) : (
                  <span className="min-w-0 truncate text-sm font-medium" title={title} data-chat-title>
                    {title}
                  </span>
                )}
                {name && (
                  <div className="flex min-w-0 items-center gap-1 text-12 text-[var(--text-tertiary)]">
                    <button
                      type="button"
                      title={name}
                      style={WINDOW_NO_DRAG_STYLE}
                      disabled={!empId}
                      className="min-w-0 max-w-[50%] shrink-0 truncate hover:text-[var(--text-secondary)] disabled:cursor-default"
                      onClick={() => empId && onOpenEmployee(empId)}
                      data-chat-employee
                    >
                      {name}
                    </button>
                    {employee?.description && (
                      <>
                        <span aria-hidden className="shrink-0">
                          ·
                        </span>
                        <span className="min-w-0 truncate" title={employee.description} data-chat-description>
                          {employee.description}
                        </span>
                      </>
                    )}
                  </div>
                )}
              </div>
              {chat && (
                <div className="flex shrink-0 items-center gap-1" style={WINDOW_NO_DRAG_STYLE}>
                  <ChatActionsMenu
                    chat={chat}
                    onRename={() => setRenaming(true)}
                    onDeleted={onDeleted}
                    onArchived={onArchived}
                    trigger={
                      <button
                        type="button"
                        aria-label={t('window.menu')}
                        className="flex h-7 w-7 items-center justify-center rounded-md hover:bg-[var(--surface-hover)]"
                      >
                        <MoreHorizontal size={15} />
                      </button>
                    }
                  />
                </div>
              )}
            </div>
          </>
        )}
        {headerActions && (
          <div className="flex shrink-0 items-center gap-0.5" style={WINDOW_NO_DRAG_STYLE}>
            {headerActions}
          </div>
        )}
      </header>

      {empty && empId ? (
        // 照 Solo 新会话：说明、输入框、开场建议整组放在页面中部
        <div className="flex min-h-0 flex-1 flex-col overflow-auto px-4">
          <div className="m-auto flex w-full max-w-3xl flex-col py-8" aria-label={t('starters.title')}>
            <div className="mb-4 flex items-center gap-3">
              {/* 头像垫一层实底，深色壁纸上也看得见 */}
              <span className="shrink-0 rounded-[10px] border border-[var(--chat-input-border)] bg-[var(--chat-input-bg)] p-1">
                <EmployeeHoverCard employeeId={empId}><EmployeeAvatar avatar={avatar} name={name} size={40} /></EmployeeHoverCard>
              </span>
              <div className="min-w-0">
                <div className="truncate text-xl font-semibold" title={name}>
                  {name}
                </div>
                <p className="text-sm text-[var(--text-secondary)]">{t('window.emptyHint')}</p>
              </div>
            </div>
            {composer}
            {!blocked && (
              <div className="mt-4 flex flex-col items-start gap-1">
                <StarterList
                  starters={shownStarters}
                  onPick={(prompt) => {
                    setInput(prompt);
                    setFocusRequest((n) => n + 1);
                  }}
                />
                {employee?.can_manage && (
                  <button
                    type="button"
                    className="inline-flex items-center gap-1.5 px-3 text-12 text-[var(--text-tertiary)] transition-colors hover:text-[var(--text-primary)]"
                    onClick={() => navigate(teamPath(spaceId, `employees/${encodeURIComponent(empId)}?tab=settings&focus=starters`))}
                  >
                    <Settings2 size={13} aria-hidden />
                    {t('starters.customize')}
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      ) : (
        <>
          <div className="relative flex min-h-0 flex-1 flex-col">
            {loadingOlder && (
              <div
                role="status"
                data-chat-loading-older
                className="pointer-events-none absolute inset-x-0 top-2 z-10 flex justify-center text-xs text-[var(--text-tertiary)]"
              >
                <span className="flex items-center gap-1.5 rounded-full border border-[var(--border-default)] bg-[var(--chat-input-bg)] px-3 py-1">
                  <Spinner size={11} />
                  {t('window.loadingOlder')}
                </span>
              </div>
            )}
            <div
              ref={setScroller}
              className="min-h-0 flex-1 overflow-auto px-4 py-4"
              aria-label={t('window.messages')}
              onScroll={(e) => {
                const el = e.currentTarget;
                stuck.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
                if (el.scrollTop < 80 && cursor && !showSkeleton) void loadOlder();
              }}
            >
              <PreviewSequenceProvider items={attachmentSequence}>
                {showSkeleton ? (
                  <div className="mx-auto max-w-3xl">
                    <ChatMessageSkeleton />
                  </div>
                ) : (
                  <MessageStream
                    key={chatId ?? 'new'}
                    sessionId={chatId ?? undefined}
                    agentKind={native.state?.agentKind === 'codex' || (!native.state && employee?.engine === 'codex') ? 'codex' : 'cc'}
                    remoteHostId="awb"
                    workingDir=""
                    messages={streamMessages}
                    historyLoaded={native.loaded}
                    taskUpdates={native.state?.taskUpdates}
                    isSessionStreaming={Boolean(headRun)}
                    conversation={conversation}
                  />
                )}
              </PreviewSequenceProvider>
            </div>
          </div>

          <div className="shrink-0 px-4 pb-4">
            <div className="mx-auto max-w-3xl">
              {pending && pending.queued.length > 0 && (
                <div
                  className="mb-2 rounded-md border border-[var(--border-default)] bg-[var(--chat-input-bg)]"
                  aria-label={t('queue.title')}
                >
                  <div className="flex items-center px-3 py-1.5 text-xs text-[var(--text-tertiary)]">
                    <span className="flex-1">{t('queue.title')}</span>
                    <button type="button" className="hover:text-[var(--text-secondary)]" onClick={() => void unqueue(undefined, false)}>
                      {t('queue.clear')}
                    </button>
                  </div>
                  {pending.queued.map((q) => (
                    <div
                      key={q.run_id}
                      className="flex items-center gap-2 border-t border-[var(--border-default)] px-3 py-1.5 text-sm"
                      data-queued-run={q.run_id}
                    >
                      <span className="min-w-0 flex-1 truncate">{toPreview(q.content)}</span>
                      <TeamTip text={pending.status === 'running' ? t('queue.steerHint') : t('queue.steerWaiting')}>
                        <span className="inline-flex shrink-0">
                          <button
                            type="button"
                            className="text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-50"
                            disabled={pending.status !== 'running'}
                            onClick={() => void steer(q.run_id)}
                          >
                            {t('queue.steer')}
                          </button>
                        </span>
                      </TeamTip>
                      <TeamTip text={t('queue.edit')}>
                        <button type="button" aria-label={t('queue.edit')} onClick={() => void unqueue(q.run_id, true)}>
                          <Pencil size={13} />
                        </button>
                      </TeamTip>
                      <TeamTip text={t('queue.remove')}>
                        <button type="button" aria-label={t('queue.remove')} onClick={() => void unqueue(q.run_id, false)}>
                          <X size={13} />
                        </button>
                      </TeamTip>
                    </div>
                  ))}
                </div>
              )}
              {pending?.run_id && <LiveStatus pending={pending} runMessages={runMessages} name={name} avatar={avatar} />}
              {chatId && <TeamConversationInteractions chatId={chatId} engine={employee?.engine} onChanged={native.refresh} />}
              {composer}
            </div>
          </div>
        </>
      )}
      {turnReview && chatId && <div role="dialog" aria-label={t('chat.turnChanges.review', { ns: 'translation' })} className="absolute inset-4 z-50 flex flex-col overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]">
        <button type="button" className="self-end p-2" onClick={() => setTurnReview(null)} aria-label={t('queue.remove')}><X size={16} /></button>
        <ReviewTabBody state={turnReview} memoryTurnChangeSets={turnChangeSets} ctx={{ tabId: 'team-turn-review', sessionId: chatId, workdir: '', remoteHostId: null, patchState: (patch) => setTurnReview((current) => current ? { ...current, ...(patch as Partial<ReviewState>) } : null), onVisibilityChange: () => {}, setCloseInterceptor: () => () => {} }} />
      </div>}
      {filePreview && chatId && <div role="dialog" className="absolute inset-4 z-50 overflow-auto rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-4"><button type="button" onClick={() => setFilePreview(null)} aria-label={t('queue.remove')}><X size={16} /></button><TeamConversationMedia chatId={chatId} url={filePreview} /></div>}
      <RunTranscriptDialog run={transcript} onClose={() => setTranscript(null)} />
    </div>
  );
}
