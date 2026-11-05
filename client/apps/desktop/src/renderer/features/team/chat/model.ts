/** 对话（第 17 项）的接口形状与纯逻辑。接口见 server/control-plane/awb_cp/team/chat.py。 */
import i18n from '../../../i18n';
import { qs, teamApi } from '../api';
import { MENTION_RE, mentionMarkdown, SLASH_SKILL_RE } from '../issues/mentions';
import type { StatusCategory, TeamAttachment, TeamRun, TeamRunMessage } from '../issues/types';
import type { UploadedBlob } from '../issues/attachments';
import { sanitizeSessionChipTitle, summarizeSessionMessageChipLabel } from '@/components/new-chat/sessionLinkPaste';
import { shortSessionId } from '@/lib/sessionId';

export interface TeamChat {
  id: string;
  space_id: string;
  employee_id: string;
  employee_name: string;
  employee_archived: boolean;
  can_invoke: boolean;
  user_id: string;
  title: string;
  project_id: string | null;
  /** 第一条消息开头带了任务引用（在任务页「问员工」发起的对话） */
  issue_id: string | null;
  status: 'active' | 'archived';
  pinned: boolean;
  pinned_at: string | null;
  has_unread: boolean;
  unread_count: number;
  last_message: { role: string; content: string; failure_reason: string | null; created_at: string } | null;
  created_at: string;
  updated_at: string;
}

export interface ChatProject {
  id: string;
  title: string;
}

/** 被取消、要退回输入框的一条输入（服务端形状，见 chat.py 的 draft-restores） */
export interface ChatDraftRestore {
  id: string;
  content: string;
  /** 这条消息原来的附件，退回时和正文一起放回输入框 */
  attachments: UploadedBlob[];
}

export interface ChatMessage {
  id: string;
  chat_id: string;
  role: 'user' | 'assistant';
  content: string;
  run_id: string | null;
  failure_reason: string | null;
  /** 用户已在对话里忽略这条失败回复：失败卡片与列表红点都不再显示 */
  failure_dismissed?: boolean;
  elapsed_ms: number | null;
  created_at: string;
  attachments: TeamAttachment[];
  /** 这条回复之后用户可能说的下一句（服务端预测，只有 1 条，`prompt` 就是那句话）；没有预测时是空数组 */
  quick_actions: ChatQuickAction[];
}

/** 预测的下一句：prompt 是填进输入框的整句话，label 与它同文 */
export interface ChatQuickAction {
  label: string;
  prompt: string;
  primary?: boolean;
}

/** 对话页顶部的常用员工（每人每个空间一组，最多 5 个） */
export interface ChatPinnedEmployee {
  employee_id: string;
  position: number;
}

export const MAX_PINNED_EMPLOYEES = 5;

export interface ChatQueued {
  run_id: string;
  status: string;
  created_at: string;
  message_id: string | null;
  content: string;
}

export interface ChatPending {
  run_id: string | null;
  status: string | null;
  created_at?: string;
  started_at?: string | null;
  wait_reason?: string | null;
  queued: ChatQueued[];
}

export interface MessagesPage {
  messages: ChatMessage[];
  has_more: boolean;
  next_cursor: string | null;
}

/** 起标题用的界面语言（与 Solo 一样跟界面设置走）；服务端按它定 prompt 与标题语言 */
const titleLocale = () => i18n.resolvedLanguage;

export const chatApi = {
  list: (spaceId: string) => teamApi.get<TeamChat[]>(`/team/v1/spaces/${spaceId}/chats?status=all`),
  /** 这个空间里我的对话中还没结束的运行（列表行上的「正在回复…」） */
  pendingAll: (spaceId: string) =>
    teamApi.get<{ run_id: string; status: string; chat_id: string; awaiting: boolean }[]>(`/team/v1/spaces/${spaceId}/chats/pending`),
  create: (spaceId: string, body: { employee_id: string; title?: string; project_id?: string | null }) =>
    teamApi.post<TeamChat>(`/team/v1/spaces/${spaceId}/chats`, body),
  get: (id: string) => teamApi.get<TeamChat>(`/team/v1/chats/${id}`),
  update: (id: string, body: { title: string } | { project_id: string | null }) =>
    teamApi.patch<TeamChat>(`/team/v1/chats/${id}`, body),
  pin: (id: string, pinned: boolean) => teamApi.patch<TeamChat>(`/team/v1/chats/${id}/pin`, { pinned }),
  archive: (id: string, archived: boolean) => teamApi.patch<TeamChat>(`/team/v1/chats/${id}/archive`, { archived }),
  remove: (id: string) => teamApi.del(`/team/v1/chats/${id}`),
  messages: (id: string, before?: string) =>
    teamApi.get<MessagesPage>(`/team/v1/chats/${id}/messages${qs({ before, limit: 50 })}`),
  send: (id: string, content: string, attachmentIds: string[]) =>
    teamApi.post<{ message: ChatMessage; run_id: string; queued: boolean }>(`/team/v1/chats/${id}/messages`, {
      content,
      attachment_ids: attachmentIds,
      locale: titleLocale(),
    }),
  read: (id: string) => teamApi.post<TeamChat>(`/team/v1/chats/${id}/read`),
  regenerateTitle: (id: string) =>
    teamApi.post<{ title: string | null; reason: string | null }>(`/team/v1/chats/${id}/title/regenerate`, {
      locale: titleLocale(),
    }),
  pending: (id: string) => teamApi.get<ChatPending>(`/team/v1/chats/${id}/pending`),
  cancelQueued: (id: string, runId?: string) =>
    teamApi.del<{ cancelled: { run_id: string; content: string; attachments: UploadedBlob[] }[] }>(
      `/team/v1/chats/${id}/queued${qs({ run_id: runId })}`,
    ),
  /** 「引导」：把这条排队消息提到队首，返回当前正在跑、要被打断的那一轮（调用方接着 stop 它） */
  prioritizeQueued: (id: string, runId: string) =>
    teamApi.post<{ run_id: string; active_run_id: string }>(`/team/v1/chats/${id}/queued/${encodeURIComponent(runId)}/prioritize`),
  /** 被取消、要退回输入框的输入（放进输入框后 consumeDraftRestore）；attachments 是这条消息原来的附件 */
  draftRestores: (id: string) =>
    teamApi.get<{ restores: ChatDraftRestore[] }>(`/team/v1/chats/${id}/draft-restores`),
  consumeDraftRestore: (id: string, restoreId: string) =>
    teamApi.del(`/team/v1/chats/${id}/draft-restores/${encodeURIComponent(restoreId)}`),
  stop: (runId: string) => teamApi.post<TeamRun>(`/team/v1/runs/${runId}/cancel`),
  /** 重跑失败的一轮（同任务页的「重试」）：同一个员工、同一条消息 */
  retry: (runId: string, fresh: boolean) => teamApi.post(`/team/v1/runs/${runId}/retry`, { fresh }),
  /** 忽略一条失败回复：返回更新后的对话（列表红点据此熄灭） */
  dismissFailure: (chatId: string, messageId: string) =>
    teamApi.post<TeamChat>(`/team/v1/chats/${chatId}/messages/${encodeURIComponent(messageId)}/dismiss-failure`),
  pinnedEmployees: (spaceId: string) => teamApi.get<ChatPinnedEmployee[]>(`/team/v1/spaces/${spaceId}/chat-pinned-employees`),
  pinEmployee: (spaceId: string, employeeId: string) =>
    teamApi.post<ChatPinnedEmployee>(`/team/v1/spaces/${spaceId}/chat-pinned-employees`, { employee_id: employeeId }),
  unpinEmployee: (spaceId: string, employeeId: string) =>
    teamApi.del(`/team/v1/spaces/${spaceId}/chat-pinned-employees/${encodeURIComponent(employeeId)}`),
};

/** Multica chat-thread-list：置顶在前、再按最近；已归档单独一组。 */
export function groupChats(chats: TeamChat[]): { pinned: TeamChat[]; recent: TeamChat[]; archived: TeamChat[] } {
  const byRecent = (a: TeamChat, b: TeamChat) => b.updated_at.localeCompare(a.updated_at);
  const active = chats.filter((c) => c.status !== 'archived');
  return {
    pinned: active.filter((c) => c.pinned).sort((a, b) => (b.pinned_at ?? '').localeCompare(a.pinned_at ?? '')),
    recent: active.filter((c) => !c.pinned).sort(byRecent),
    archived: chats.filter((c) => c.status === 'archived').sort(byRecent),
  };
}

/** 带着任务问员工时，第一条消息开头的任务引用（服务端 chat_view 按同一格式认出 issue_id）。 */
export interface IssueRef {
  id: string;
  identifier: string;
  title: string;
  /** 输入框里的任务 chip 画状态图标用 */
  status?: string;
  status_category?: StatusCategory | null;
}

export function withIssueRef(ref: IssueRef, text: string): string {
  return `${mentionMarkdown('issue', ref.id, `${ref.identifier} ${ref.title}`)}\n\n${text}`;
}

const LEADING_ISSUE_RE = /^\[([^\]]+)\]\(mention:\/\/issue\/([0-9A-Za-z_-]+)\)\s*/;

/** 拆出消息开头的任务引用：气泡里画成任务 chip，后面是正文。 */
export function splitIssueRef(content: string): { ref: { id: string; label: string } | null; text: string } {
  const m = LEADING_ISSUE_RE.exec(content);
  return m ? { ref: { id: m[2], label: m[1] }, text: content.slice(m[0].length) } : { ref: null, text: content };
}

/** 「添加到当前对话」放进输入框的消息链接：照 Solo 的消息胶囊，文字是消息摘要，没有文字的消息用短 id */
export function messageLinkMarkdown(content: string, clientId: string, href: string): string {
  const label = sanitizeSessionChipTitle(summarizeSessionMessageChipLabel(toPreview(content))) || shortSessionId(clientId);
  return `[${label}](${href})`;
}

/** 列表行第二行的预览：提及换成名字，Markdown / 多行收成一行（照 Multica chat-thread-list toPreview）。 */
export function toPreview(content: string): string {
  return content
    .replace(MENTION_RE, '$1')
    .replace(SLASH_SKILL_RE, '/$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#*`>~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 列表行时间（照 Multica formatChatTime）：今天写钟点，今年写月/日，更早写完整日期。 */
export function formatChatTime(iso: string, locale: string, now = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
  if (d.getFullYear() === now.getFullYear()) return d.toLocaleDateString(locale, { month: 'numeric', day: 'numeric' });
  return d.toLocaleDateString(locale);
}

export type Stage = 'retrying' | 'queued' | 'waiting' | 'starting' | 'thinking' | 'typing';
export type ToolActivity = 'command' | 'reading' | 'searching' | 'editing' | 'web' | 'tool';

const TOOL_BY_SLUG: Record<string, ToolActivity> = {
  bash: 'command',
  exec: 'command',
  shell: 'command',
  read: 'reading',
  glob: 'reading',
  grep: 'searching',
  write: 'editing',
  edit: 'editing',
  multiedit: 'editing',
  multi_edit: 'editing',
  apply_patch: 'editing',
  web_search: 'web',
  websearch: 'web',
  webfetch: 'web',
};

/** 照 Multica task-status-pill pickStageKeys：排队状态看运行状态，跑起来后看最近一条执行记录。 */
export function pickStage(
  status: string | null | undefined,
  messages: readonly TeamRunMessage[],
): { stage: Stage; tool?: ToolActivity; toolName?: string } {
  if (status === 'deferred') return { stage: 'retrying' };
  if (status === 'waiting_local_directory') return { stage: 'waiting' };
  if (status === 'queued') return { stage: 'queued' };
  if (status === 'dispatched' && !messages.length) return { stage: 'starting' };
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.type === 'error' || m.type === 'tool_result') continue;
    if (m.type === 'text') return { stage: 'typing' };
    if (m.type === 'tool_use') {
      const name = m.tool ?? '';
      return { stage: 'thinking', tool: TOOL_BY_SLUG[name.toLowerCase()] ?? 'tool', toolName: name };
    }
    return { stage: 'thinking' };
  }
  return { stage: 'thinking' };
}

export const FALLBACK_STARTERS = ['capabilities', 'firstTask', 'recommend'] as const;
