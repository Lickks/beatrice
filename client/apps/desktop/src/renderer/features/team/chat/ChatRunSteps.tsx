/**
 * 一轮回复的过程，用 Solo 会话同一个「已工作 Ns ›」工作组（WorkGroupBlock）就地展开（Multica「N steps」）：
 * 运行中是「正在工作…」加最近几步的实时预览，下面一行「<员工头像> 员工名 ⟳ 思考中 · 12s」（14px 次要文字、转圈常在、秒数每秒跳，照 Multica「Typing · 15s」）；
 * 结束后折叠在回复上方，点开才去取这一轮的执行记录；失败的一轮展开后只列步骤，报错只在下面的失败卡片里出现一次。
 * 「查看详情」只在跑完后出现（展开「已工作」最下面），打开执行记录弹窗（筛选、时间轴、复制全部）；运行中照 Multica 状态行不放入口。
 */
import { Check, Copy } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';

import { CHAT_ICON_BUTTON_CLASS } from '@/components/chat/chatChrome';
import { WorkGroupBlock, type WorkGroupChild } from '@/components/chat/WorkGroupBlock';
import { Spinner } from '@/components/ui/spinner';
import type { ChatMessage as MakerMessage } from '@/lib/makerChatStore';
import { formatSessionDuration } from '@/lib/sessionDurationFormat';
import { cn } from '@/lib/utils';

import { TeamTip } from '../components/TeamTip';
import { ShimmerText } from '../components/motion';
import { ActorFace } from '../avatar/ActorAvatar';
import { buildTranscript, summarizeTeamResult, type TranscriptItem } from '../issues/detail/ExecutionLog';
import { useRunMessages } from '../issues/detail/runMessages';
import { TeamMarkdown } from '../issues/mentions';
import type { TeamRunMessage } from '../issues/types';
import { pickStage, type ChatPending } from './model';

const blockId = (runId: string) => `team-chat-run:${runId}`;
const norm = (s: string | null | undefined) => (s ?? '').trim();

/** 回复正文和 Solo 一样 15px / 1.6 行高 */
export function ReplyMarkdown({ content }: { content: string }) {
  return (
    <div className="min-w-0 [&>div]:text-15 [&>div]:leading-[1.6]">
      <TeamMarkdown content={content} />
    </div>
  );
}

/** 执行记录事件 → 工作组子项：相邻的工具合成一段，思考一行，中间说的话、报错原样放。 */
function workChildren(items: TranscriptItem[], runId: string, running: boolean, t: TFunction): WorkGroupChild[] {
  const out: WorkGroupChild[] = [];
  for (const item of items) {
    const clientId = `${blockId(runId)}:${item.seq}`;
    if (item.kind === 'tool') {
      const message = { clientId, role: 'tool_use', content: '', toolName: item.toolName, toolInput: item.input } as MakerMessage;
      let group = out.at(-1);
      if (group?.kind !== 'tools') {
        group = { kind: 'tools', key: clientId, toolCalls: [], resultMap: new Map(), settledIds: new Set() };
        out.push(group);
      }
      group.toolCalls.push(message);
      if (item.output != null) group.resultMap.set(clientId, item.team ? summarizeTeamResult(item.output, t) : item.output);
      if (item.output != null || !running) group.settledIds.add(clientId);
    } else if (item.kind === 'thinking') {
      out.push({ kind: 'thinking', key: clientId, message: { clientId, role: 'thinking', content: item.content ?? '' } as MakerMessage });
    } else {
      const content = item.content ?? '';
      out.push({
        kind: 'rendered',
        key: clientId,
        renderNode: () =>
          item.kind === 'error' ? (
            <p className="whitespace-pre-wrap break-words text-sm text-[var(--error-fg)]">{content}</p>
          ) : (
            <ReplyMarkdown content={content} />
          ),
      });
    }
  }
  return out;
}

function Note({ children, onMount }: { children: ReactNode; onMount?: () => void }) {
  useEffect(() => onMount?.(), [onMount]);
  return <div className="flex items-center gap-1.5 px-2 py-1 text-13 text-[var(--text-tertiary)]">{children}</div>;
}

/** 结束了的一轮：回复上方的「已工作 Ns ›」，展开时才取执行记录（回复正文、失败时的报错不再重复列出）。 */
export function ReplySteps({
  runId,
  durationMs,
  reply,
  failed = false,
  onDetails,
}: {
  runId: string;
  durationMs?: number;
  reply: string;
  /** 这一轮失败了：报错在失败卡片里，展开区不再列 */
  failed?: boolean;
  onDetails: (runId: string) => void;
}) {
  const { t } = useTranslation('teamRuns');
  const { t: tc } = useTranslation('teamChat');
  // 展开（「加载中」那行挂上）时才取这一轮的消息，和任务页、执行记录弹窗读同一份缓存
  const [wanted, setWanted] = useState(false);
  const { messages, load: state, reload } = useRunMessages(runId, wanted);
  const load = useCallback(() => setWanted(true), []);
  const items = useMemo<TranscriptItem[] | null>(() => {
    if (state === 'error') return [];
    if (state !== 'done') return null;
    return buildTranscript(messages, null, t).filter((i) => !(i.kind === 'text' && norm(i.content) === norm(reply)) && !(failed && i.kind === 'error'));
  }, [state, messages, t, reply, failed]);
  const children = useMemo<WorkGroupChild[]>(() => {
    if (items === null) {
      return [{ kind: 'rendered', key: 'loading', renderNode: () => <Note onMount={load}><Spinner size={12} />{tc('steps.loading')}</Note> }];
    }
    const details: WorkGroupChild = {
      kind: 'rendered',
      key: 'details',
      renderNode: () => (
        <button type="button" className="self-start px-2 text-13 text-[var(--text-tertiary)] hover:text-[var(--text-secondary)]" onClick={() => onDetails(runId)}>
          {tc('steps.details')}
        </button>
      ),
    };
    if (state === 'error') {
      return [
        {
          kind: 'rendered',
          key: 'failed',
          renderNode: () => (
            <Note>
              {tc('steps.failed')}
              <button type="button" className="text-[var(--text-secondary)] hover:text-[var(--text-primary)]" onClick={reload}>
                {tc('steps.retry')}
              </button>
            </Note>
          ),
        },
        details,
      ];
    }
    if (!items.length) return [{ kind: 'rendered', key: 'none', renderNode: () => <Note>{tc('steps.none')}</Note> }, details];
    return [...workChildren(items, runId, false, t), details];
  }, [items, state, reload, load, onDetails, runId, t, tc]);
  return <WorkGroupBlock blockId={blockId(runId)} durationMs={durationMs} childItems={children} />;
}

/** 发出后已经等了几秒，每秒走一次 */
function useWaitedSeconds(since: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const h = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(h);
  }, []);
  return Math.max(0, Math.floor((now - since) / 1000));
}

/** 正在跑的一轮在消息流里的部分：工作组实时预览 + 已经说出来的话（谁在回、阶段、秒数见 {@link LiveStatus}）。 */
export function LiveSteps({ pending, runMessages }: { pending: ChatPending; runMessages: TeamRunMessage[] }) {
  const { t } = useTranslation('teamRuns');
  const runId = pending.run_id ?? '';
  const items = useMemo(() => buildTranscript(runMessages, null, t), [runMessages, t]);
  // 最后一个动作之后说的话就是正在写的回复，放在工作组下面
  let cut = items.length;
  while (cut > 0 && items[cut - 1].kind === 'text') cut -= 1;
  const work = items.slice(0, cut);
  const said = items.slice(cut);
  const children = workChildren(work, runId, true, t);
  const started = Date.parse(pending.started_at ?? pending.created_at ?? '');
  if (!work.length && !said.length) return null;
  return (
    <div className="flex flex-col gap-2">
      {work.length > 0 && (
        <WorkGroupBlock blockId={blockId(runId)} isStreaming startedAtMs={Number.isNaN(started) ? undefined : started} childItems={children} />
      )}
      {said.map((i) => (
        <ReplyMarkdown key={i.seq} content={i.content ?? ''} />
      ))}
    </div>
  );
}

/** 正在跑的一轮的状态行，钉在输入框正上方（消息再短也不飘到顶上）：转圈、员工名、当前阶段、实时秒数。 */
export function LiveStatus({
  pending,
  runMessages,
  name,
  employeeId,
}: {
  pending: ChatPending;
  runMessages: TeamRunMessage[];
  name: string;
  employeeId: string | undefined;
}) {
  const { t: tc } = useTranslation('teamChat');
  const { stage, tool, toolName } = pickStage(pending.status, runMessages);
  const [mountedAt] = useState(() => Date.now());
  const queuedAt = Date.parse(pending.created_at ?? pending.started_at ?? '');
  // 服务端时钟比本机快时 created_at 在「未来」，秒数会一直停在 0：取不晚于打开时的那个
  const waited = useWaitedSeconds(Number.isNaN(queuedAt) ? mountedAt : Math.min(queuedAt, mountedAt));
  return (
    <div role="status" aria-label={tc('status.label')} className="mb-2">
      {/* 和 Solo 工作组标题同为 14px 次要文字：转圈一直在，员工名、阶段、实时秒数 */}
      <div className="flex min-w-0 items-center gap-1.5 text-14 text-[var(--text-secondary)]">
        {name && (
          <>
            <ActorFace type="employee" id={employeeId} name={name} size="sm" />
            <span className="min-w-0 max-w-[200px] truncate font-medium text-[var(--text-primary)]" title={name}>
              {name}
            </span>
          </>
        )}
        <Spinner size={14} className="shrink-0 text-[var(--text-secondary)]" />
        <span data-stage={stage} className="shrink-0">
          <ShimmerText active={stage !== 'waiting'}>
            {stage === 'queued' && pending.wait_reason === 'node_busy'
              ? tc('stage.nodeBusy')
              : tc(`stage.${stage}`) + (tool ? ` · ${tc(`tool.${tool}`, { name: toolName })}` : '') + (stage === 'waiting' && pending.wait_reason ? ` · ${pending.wait_reason}` : '')}
          </ShimmerText>
        </span>
        <span className="shrink-0 tabular-nums" data-waited>
          · {waited}s
        </span>
      </div>
    </div>
  );
}

/** 回复下方：「回复用时 Ns」+ 复制（Multica「Replied in 23s · Copy」）；复制钮照 Solo 消息操作条，悬停这条回复时才出现。 */
export function ReplyFooter({ elapsedMs, text }: { elapsedMs: number | null; text: string }) {
  const { t } = useTranslation('teamChat');
  const { t: common } = useTranslation();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const h = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(h);
  }, [copied]);
  const Icon = copied ? Check : Copy;
  return (
    <div className="flex h-6 items-center gap-0.5 text-12 text-[var(--settings-section-desc)]">
      {elapsedMs != null && <span className="mr-1">{t('message.replied', { duration: formatSessionDuration(elapsedMs, common) })}</span>}
      {text && (
        <TeamTip text={copied ? t('message.copied') : t('message.copy')}>
          <button
            type="button"
            aria-label={copied ? t('message.copied') : t('message.copy')}
            className={cn(
              CHAT_ICON_BUTTON_CLASS,
              'group/copy h-6 w-6 transition-opacity enabled:hover:bg-[var(--cmd-palette-item-hover)]',
              copied ? 'opacity-100' : 'opacity-0 focus-visible:opacity-100 group-hover/reply:opacity-100',
            )}
            onClick={() =>
              void navigator.clipboard
                ?.writeText(text)
                .then(() => setCopied(true))
                .catch(() => {})
            }
          >
            <Icon size={14} strokeWidth={2} className="text-[var(--cmd-palette-item-meta)] group-hover/copy:text-[var(--msg-assistant-text)]" />
          </button>
        </TeamTip>
      )}
    </div>
  );
}
