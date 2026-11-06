import type { AgentEvent } from '@cindy/maker-core';
import type { TurnChangeSetDetail } from './turnChangeSet.js';

/** Team 的独立展示事件；标识只用于内存投影，不对应本地消息数据库。 */
export interface TeamConversationEvent {
  event: AgentEvent;
  persistId?: string;
  resolvedContent?: string;
  createdAt: number;
  runId: string;
  seq: number;
  eventIndex: number;
  generation: string;
  engine: 'claude' | 'codex';
}

/** Renderer 只能选择聊天和回放位置，不能提交 SDK / JSON-RPC 事件。 */
export interface TeamConversationReplayInput {
  chatId: string;
  afterSeq?: number;
  reset?: boolean;
}

/** 原引擎的定位锚点，供分叉/回溯选择真实 SDK 位置，不能用展示 ID 替代。 */
export interface TeamConversationAnchor {
  kind: 'user' | 'assistant';
  fileSnapshot?: { sessionId: string; runId: string; commit: string; anchorId: string } | null;
  runId: string;
  seq: number;
  generation: string;
  engine: 'claude' | 'codex';
  clientId?: string;
  sessionId?: string;
  userUuid?: string;
  assistantUuid?: string;
  turnId?: string;
  threadStart?: boolean;
}

export interface TeamConversationMedia {
  runId: string;
  seq: number;
  sourcePath: string;
  path: string;
  mime: string;
  blobId?: string;
}

/** 游标基于 CP 原始事件；同一 seq 可以产生多个展示事件。 */
export interface TeamConversationReplayResult {
  events: TeamConversationEvent[];
  anchors: TeamConversationAnchor[];
  visibleRunIds: string[];
  media: TeamConversationMedia[];
  turnChangeSets: TurnChangeSetDetail[];
  next_cursor: number;
  high_watermark: number;
  generation: string;
  revision: number;
  /** 为 true 时，events 是从 0 重建的快照，调用方应替换展示状态。 */
  reset?: true;
  /**
   * 为 true 时主进程投影自上次回放后没有任何变化（没有新事件、锚点 / 媒体也没动）：
   * 调用方应只推进游标，不重建展示状态、不 setSnapshot。
   */
  unchanged?: true;
}

export const TEAM_CONVERSATION_REPLAY_CHANNEL = 'team:replayConversation';

export interface TeamConversationFileInput { chatId: string; path: string }
export type TeamConversationFileResult =
  | { kind?: 'image'; dataUrl: string; mimeType: string; byteLength: number; text?: never; fileName?: never }
  | { kind: 'text'; text: string; fileName: string; mimeType: 'text/plain'; byteLength: number; dataUrl?: never };
export const TEAM_CONVERSATION_READ_FILE_CHANNEL = 'team:readConversationFile';

