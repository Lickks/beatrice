import type { AgentEvent, createTeamEngineAdapter } from '@cindy/maker-core';
import type { TeamConversationAnchor, TeamConversationEvent, TeamConversationMedia, TeamConversationReplayInput, TeamConversationReplayResult } from '../../shared/teamConversation.js';

/** CP 私有聊天流的原始事件；只能由 main 的受控 HTTP 入口提供。 */
export interface TeamRawConversationEvent {
  chat_id: string;
  run_id: string;
  engine: 'claude' | 'codex';
  seq: number;
  run_seq: number;
  generation: string;
  direction: 'inbound' | 'outbound';
  event: Record<string, unknown>;
  created_at: string;
}

export interface TeamRawConversationPage {
  events: TeamRawConversationEvent[];
  next_cursor: number;
  high_watermark: number;
  generation: string;
  revision: number;
}

type Adapter = ReturnType<typeof createTeamEngineAdapter>;
interface CodexAnchorState {
  rootThreadId?: string;
  pendingThreads: Map<string | number, string>;
  children: Set<string>;
}

interface ChatState {
  adapter: Adapter;
  cursor: number;
  generation: string;
  revision: number;
  highWatermark: number;
  events: TeamConversationEvent[];
  anchors: TeamConversationAnchor[];
  media: TeamConversationMedia[];
  runAnchors: Map<string, TeamConversationAnchor>;
  codexAnchors: Map<string, CodexAnchorState>;
  visibleRuns: Map<string, number>;
  branchRevision: number;
  resetSeq: number;
  runs: Set<string>;
  runSeqs: Map<string, number>;
  results: Map<string, { id: string; fullText?: string; summary?: string }>;
  textBlocks: Map<string, string>;
  epoch: number;
  queue: Promise<unknown>;
}

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const sequence = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;

/** 不接受附加 SDK 输入字段，避免把回放 IPC 变成任意事件注入入口。 */
export function parseTeamConversationReplayInput(value: unknown): TeamConversationReplayInput {
  if (!record(value) || Object.keys(value).some(key => !['chatId', 'afterSeq', 'reset'].includes(key)) ||
      typeof value.chatId !== 'string' || !/^[\w-]{1,128}$/.test(value.chatId) ||
      (value.afterSeq !== undefined && !sequence(value.afterSeq)) ||
      (value.reset !== undefined && typeof value.reset !== 'boolean')) {
    throw new Error('Invalid Team conversation replay input');
  }
  return value as unknown as TeamConversationReplayInput;
}

/** 每个聊天独占 translator 状态；窗口只读取缓存，绝不创建 Maker / Session 或写本地库。 */
export class TeamConversationReplayService {
  private readonly chats = new Map<string, ChatState>();
  private scope = '';
  constructor(private readonly deps: {
    createAdapter: () => Adapter;
    fetchPage: (chatId: string, afterSeq: number) => Promise<TeamRawConversationPage>;
    /** 包含账号和端点，不包含会随续期轮换的访问票。 */
    getScope: () => string;
  }) {}

  dispose(): void {
    for (const chat of this.chats.values()) chat.adapter.dispose();
    this.chats.clear();
  }

  replay(input: TeamConversationReplayInput): Promise<TeamConversationReplayResult> {
    const scope = this.deps.getScope();
    if (!scope) return Promise.reject(new Error('Team conversation requires a signed-in account'));
    if (scope !== this.scope) { this.dispose(); this.scope = scope; }
    let chat = this.chats.get(input.chatId);
    if (!chat) {
      chat = { adapter: this.deps.createAdapter(), cursor: 0, generation: '', revision: 0, highWatermark: 0,
        events: [], anchors: [], media: [], runAnchors: new Map(), codexAnchors: new Map(), visibleRuns: new Map(), branchRevision: 0, resetSeq: 0, runs: new Set(), runSeqs: new Map(), results: new Map(), textBlocks: new Map(), epoch: 0, queue: Promise.resolve() };
      this.chats.set(input.chatId, chat);
    }
    const state = chat;
    const requestedEpoch = state.epoch;
    const work = state.queue.then(async () => {
      this.assertScope(scope, input.chatId, state);
      const after = input.afterSeq ?? 0;
      const branchRevision = state.branchRevision;
      let reset = !state.generation || after > state.cursor || (input.reset === true && requestedEpoch === state.epoch);
      let replaced = requestedEpoch !== state.epoch;
      try {
        if (reset) this.clear(state);
        const page = await this.deps.fetchPage(input.chatId, state.cursor);
        this.assertScope(scope, input.chatId, state);
        this.validatePage(page, input.chatId);
        if (state.generation && (page.generation !== state.generation || page.revision < state.revision ||
            page.high_watermark < state.cursor || !this.isContiguous(state, page))) {
          reset = true;
          replaced = true;
          this.clear(state);
          await this.rebuild(input.chatId, state, scope);
        } else if (reset) {
          await this.rebuild(input.chatId, state, scope, page);
        } else {
          this.consume(state, page, page.high_watermark);
        }
        this.assertScope(scope, input.chatId, state);
        // 多窗口同时要求 reset 时，后到的窗口仍取完整快照，但不会再次喂入同一批事件。
        if (reset) state.resetSeq = state.cursor;
        reset ||= input.reset === true || after === 0 || replaced || after < state.resetSeq || branchRevision !== state.branchRevision;
        return { events: reset ? state.events.slice() : state.events.filter(event => event.seq > after), anchors: state.anchors.slice(),
          visibleRunIds: [...state.visibleRuns.keys()], media: state.media.slice(),
          next_cursor: state.cursor, high_watermark: state.highWatermark, generation: state.generation,
          revision: state.revision, ...(reset ? { reset: true as const } : {}) };
      } catch (error) {
        // translator 可能已消费部分页；失败后整份丢弃，重试必须从完整边界开始。
        this.clear(state);
        throw error;
      }
    });
    state.queue = work.catch(() => undefined);
    return work;
  }

  private assertScope(scope: string, chatId: string, state: ChatState): void {
    if (scope !== this.deps.getScope() || this.chats.get(chatId) !== state) throw new Error('Team conversation account changed');
  }

  private clear(state: ChatState): void {
    state.adapter.reset();
    state.cursor = 0; state.generation = ''; state.revision = 0; state.highWatermark = 0; state.resetSeq = 0;
    state.events = []; state.anchors = []; state.media = []; state.runAnchors.clear(); state.codexAnchors.clear(); state.visibleRuns.clear(); state.runs.clear(); state.runSeqs.clear(); state.results.clear(); state.textBlocks.clear(); state.epoch++;
  }

  private validatePage(page: TeamRawConversationPage, chatId: string): void {
    if (!record(page) || !Array.isArray(page.events) || !sequence(page.next_cursor) || !sequence(page.high_watermark) ||
        typeof page.generation !== 'string' || !page.generation || !sequence(page.revision) || page.next_cursor > page.high_watermark) {
      throw new Error('Invalid Team conversation page');
    }
    for (const raw of page.events) {
      if (!record(raw) || raw.chat_id !== chatId || typeof raw.run_id !== 'string' || !raw.run_id ||
          !['claude', 'codex'].includes(raw.engine) || !sequence(raw.seq) || raw.seq === 0 ||
          !sequence(raw.run_seq) || raw.run_seq === 0 || typeof raw.generation !== 'string' || !raw.generation ||
          !['inbound', 'outbound'].includes(raw.direction) || !record(raw.event) ||
          typeof raw.created_at !== 'string' || !Number.isFinite(Date.parse(raw.created_at)) || raw.seq > page.next_cursor) {
        throw new Error('Invalid Team conversation event');
      }
    }
  }

  private isContiguous(state: ChatState, page: TeamRawConversationPage): boolean {
    let seq = state.cursor;
    const runs = new Map(state.runSeqs);
    for (const raw of page.events) {
      if (raw.seq <= seq) continue;
      if (raw.seq !== seq + 1 || raw.run_seq !== (runs.get(raw.run_id) ?? 0) + 1) return false;
      seq = raw.seq; runs.set(raw.run_id, raw.run_seq);
    }
    return seq === page.next_cursor;
  }

  private async rebuild(chatId: string, state: ChatState, scope: string, first?: TeamRawConversationPage): Promise<void> {
    let page = first ?? await this.deps.fetchPage(chatId, 0);
    this.assertScope(scope, chatId, state);
    this.validatePage(page, chatId);
    const target = page.high_watermark; // 固定快照上界；活跃 run 不得让 hydrate 永远追赶。
    const generation = page.generation;
    const revision = page.revision;
    for (;;) {
      this.validatePage(page, chatId);
      if (page.generation !== generation || page.revision < revision || !this.isContiguous(state, page)) {
        throw new Error('Team conversation changed or has an incomplete run; retry from zero');
      }
      const before = state.cursor;
      this.consume(state, page, target);
      if (state.cursor >= target) return;
      if (state.cursor === before) throw new Error('Team conversation replay did not advance');
      page = await this.deps.fetchPage(chatId, state.cursor);
      this.assertScope(scope, chatId, state);
    }
  }

  private consume(state: ChatState, page: TeamRawConversationPage, target: number): void {
    state.generation = page.generation; state.revision = page.revision; state.highWatermark = target;
    for (const raw of page.events) {
      if (raw.seq <= state.cursor || raw.seq > target) continue;
      if (raw.event.type === 'team_branch_reset') {
        const cutoff = raw.event.cutoff_seq;
        if (!sequence(cutoff) || cutoff >= raw.seq || typeof raw.event.anchor_run_id !== 'string' ||
            !['before', 'after'].includes(String(raw.event.mode))) throw new Error('Invalid Team branch reset');
        const keep = (seq: number) => raw.event.mode === 'before' ? seq < cutoff : seq <= cutoff;
        state.events = state.events.filter(event => keep(event.seq));
        state.anchors = state.anchors.filter(anchor => keep(anchor.seq));
        state.media = state.media.filter(media => keep(media.seq));
        for (const [runId, seq] of state.visibleRuns) {
          if (!keep(seq) || (raw.event.mode === 'before' && runId === raw.event.anchor_run_id)) state.visibleRuns.delete(runId);
        }
        state.adapter.reset(); state.runs.clear(); state.results.clear(); state.textBlocks.clear(); state.runAnchors.clear(); state.codexAnchors.clear();
        for (const anchor of state.anchors) state.runAnchors.set(JSON.stringify([anchor.generation, anchor.runId]), anchor);
        state.branchRevision++; state.resetSeq = raw.seq;
        state.cursor = raw.seq; state.runSeqs.set(raw.run_id, raw.run_seq);
        continue;
      }
      if (!state.visibleRuns.has(raw.run_id)) state.visibleRuns.set(raw.run_id, raw.seq);
      if (raw.event.type === 'team_media') {
        const { source_path, path, mime, blob_id } = raw.event;
        if (typeof source_path !== 'string' || typeof path !== 'string' || typeof mime !== 'string' ||
            (!path && (typeof blob_id !== 'string' || !blob_id))) throw new Error('Invalid Team media event');
        state.media.push({ runId: raw.run_id, seq: raw.seq, sourcePath: source_path, path, mime,
          ...(typeof blob_id === 'string' && blob_id ? { blobId: blob_id } : {}) });
        state.cursor = raw.seq; state.runSeqs.set(raw.run_id, raw.run_seq);
        continue;
      }
      const firstEvent = state.events.length;
      if (raw.event.type === 'team_history_message') {
        // 存量已经翻译好的记录单独投影，绝不包装成虚构的 SDK 消息。
        for (const event of this.legacyEvents(raw)) this.project(state, raw, event);
        this.indexEvents(state, firstEvent);
        state.cursor = raw.seq;
        state.runSeqs.set(raw.run_id, raw.run_seq);
        continue;
      }
      this.captureAnchor(state, raw);
      const key = JSON.stringify([raw.generation, raw.run_id]);
      let events: AgentEvent[] = [];
      if (!state.runs.has(key)) {
        state.runs.add(key);
        events.push(...state.adapter.start({ run_id: raw.run_id, generation: raw.generation, engine: raw.engine,
          ...(typeof raw.event.model === 'string' ? { model: raw.event.model } : {}),
          ...(typeof raw.event.context_window === 'number' ? { contextWindow: raw.event.context_window } : {}),
          ...(typeof raw.event.fresh_execution === 'boolean' ? { freshExecution: raw.event.fresh_execution } : {}) }));
      }
      if (raw.event.type === 'team_run_finished') {
        const status = raw.event.status;
        if (status !== 'completed' && status !== 'failed' && status !== 'cancelled') throw new Error('Invalid Team run status');
        events.push(...state.adapter.finish({ run_id: raw.run_id, generation: raw.generation, status,
          ...(typeof raw.event.error === 'string' ? { error: raw.event.error } : {}) }));
      } else if (raw.event.type !== 'team_run_started') {
        events.push(...state.adapter.accept({ engine: raw.engine, run_id: raw.run_id, generation: raw.generation,
          direction: raw.direction, event: raw.event }));
      }
      for (const event of events) this.project(state, raw, event);
      this.indexEvents(state, firstEvent);
      state.cursor = raw.seq;
      state.runSeqs.set(raw.run_id, raw.run_seq);
    }
  }

  private indexEvents(state: ChatState, first: number): void {
    for (let index = first; index < state.events.length; index++) state.events[index].eventIndex = index - first;
  }

  private legacyEvents(raw: TeamRawConversationEvent): AgentEvent[] {
    const message = raw.event.message;
    if (!record(message) || message.role === 'user') return [];
    const text = typeof message.content === 'string' ? message.content : '';
    const toolUseId = typeof message.call_id === 'string' ? message.call_id : `legacy-${raw.seq}`;
    switch (message.type) {
      case 'text': return [{ type: 'text', data: { text, isFinal: true } }];
      case 'thinking': return [{ type: 'thinking', data: { stage: 'final', blockId: `legacy-${raw.seq}`, text, durationMs: 0 } }];
      case 'tool_use': return [{ type: 'tool_use', data: { toolUseId, toolName: message.tool, input: message.input } }];
      case 'tool_result': return [{ type: 'tool_result_full', data: { toolUseId,
        fullText: typeof message.output === 'string' ? message.output : text } }];
      case 'error': return [{ type: 'error', data: { message: text, isTerminal: true } }];
      default: return [];
    }
  }

  private captureAnchor(state: ChatState, raw: TeamRawConversationEvent): void {
    const event = raw.event;
    const key = JSON.stringify([raw.generation, raw.run_id]);
    const fresh = event.type === 'team_run_started' && event.fresh_execution === true;
    const previous = fresh ? undefined : state.runAnchors.get(key) ?? [...state.runAnchors.values()].reverse()
      .find(anchor => anchor.generation === raw.generation && anchor.engine === raw.engine);
    const anchor: TeamConversationAnchor = { ...previous, runId: raw.run_id, seq: raw.seq,
      generation: raw.generation, engine: raw.engine };
    if (fresh || previous) state.runAnchors.set(key, anchor);
    let observed = false;
    if (raw.engine === 'claude') {
      if (['system', 'user', 'assistant'].includes(String(event.type)) && typeof event.session_id === 'string' && event.session_id) {
        if (anchor.sessionId && anchor.sessionId !== event.session_id) {
          delete anchor.assistantUuid; delete anchor.userUuid; delete anchor.turnId;
          anchor.threadStart = true;
        }
        anchor.sessionId = event.session_id;
        observed = true;
      }
      const message = record(event.message) ? event.message : {};
      const toolReply = Array.isArray(message.content) && message.content.some(block => record(block) && block.type === 'tool_result');
      if ((event.type === 'user' || event.type === 'assistant') && !toolReply && typeof event.uuid === 'string' && event.uuid && !event.parent_tool_use_id) {
        if (event.type === 'user') {
          anchor.userUuid = event.uuid;
          anchor.threadStart = !anchor.assistantUuid;
        } else {
          anchor.assistantUuid = event.uuid;
          anchor.threadStart = false;
        }
        observed = true;
      }
    } else {
      const params = record(event.params) ? event.params : {};
      const result = record(event.result) ? event.result : {};
      const thread = record(params.thread) ? params.thread : record(result.thread) ? result.thread : {};
      const turn = record(params.turn) ? params.turn : record(result.turn) ? result.turn : {};
      let tracking = state.codexAnchors.get(key);
      if (!tracking || fresh) {
        tracking = { rootThreadId: previous?.sessionId, pendingThreads: new Map(), children: new Set() };
        state.codexAnchors.set(key, tracking);
      }
      const rpcId = event.id;
      if (raw.direction === 'outbound' && (typeof rpcId === 'string' || typeof rpcId === 'number')) {
        tracking.pendingThreads.delete(rpcId);
        if (['thread/start', 'thread/resume'].includes(String(event.method))) tracking.pendingThreads.set(rpcId, String(event.method));
        return;
      }
      let rootResponse = false;
      if (raw.direction === 'inbound' && event.method === undefined && (typeof rpcId === 'string' || typeof rpcId === 'number')) {
        rootResponse = tracking.pendingThreads.has(rpcId);
        tracking.pendingThreads.delete(rpcId);
      }
      if (raw.direction !== 'inbound') return;
      const source = record(thread.source) ? thread.source : {};
      const child = Object.hasOwn(source, 'subAgent') || Object.hasOwn(source, 'sub_agent') ||
        (typeof thread.source === 'string' && /sub.?agent/i.test(thread.source));
      const sessionId = typeof params.threadId === 'string' ? params.threadId : typeof thread.id === 'string' ? thread.id : undefined;
      if (sessionId && child) tracking.children.add(sessionId);
      if (sessionId && !child && (rootResponse || (!tracking.rootThreadId && event.method === 'thread/started'))) {
        tracking.rootThreadId = sessionId;
        if (anchor.sessionId !== sessionId) { delete anchor.turnId; anchor.threadStart = true; }
        anchor.sessionId = sessionId;
        observed = true;
      }
      if (!sessionId || sessionId !== tracking.rootThreadId || tracking.children.has(sessionId)) return;
      if (typeof turn.id === 'string' && turn.id && ['turn/started', 'turn/completed'].includes(String(event.method))) {
        anchor.turnId = turn.id;
        anchor.threadStart = false;
        observed = true;
      } else if (event.method === 'thread/started' && !anchor.turnId) {
        anchor.threadStart = true;
        observed = true;
      }
    }
    if (observed) {
      state.runAnchors.set(key, anchor);
      state.anchors.push(anchor);
    }
  }

  private attachAnchor(state: ChatState, raw: TeamRawConversationEvent, clientId?: string): void {
    const key = JSON.stringify([raw.generation, raw.run_id]);
    const anchor = state.runAnchors.get(key);
    if (!anchor || !clientId) return;
    if (raw.engine === 'codex') {
      const params = record(raw.event.params) ? raw.event.params : {};
      const thread = record(params.thread) ? params.thread : {};
      const threadId = typeof params.threadId === 'string' ? params.threadId : thread.id;
      const root = state.codexAnchors.get(key)?.rootThreadId;
      // 子线程的输出不能获得父会话的回退/分叉动作。
      if (!root || (threadId !== undefined && threadId !== root)) return;
    }
    const updated = { ...anchor, seq: raw.seq, clientId };
    const index = state.anchors.findIndex(existing => existing.clientId === clientId);
    if (index >= 0) state.anchors[index] = updated;
    else state.anchors.push(updated);
  }

  private project(state: ChatState, raw: TeamRawConversationEvent, incoming: AgentEvent): void {
    // 不把账号用量、SDK 会话身份、内部生命周期令牌混进聊天展示通道。
    if (['account_usage', 'session_id', 'unreported_usage'].includes(incoming.type)) return;
    const event: AgentEvent = { type: incoming.type, data: incoming.data,
      ...(incoming.source ? { source: incoming.source } : {}), ...(incoming.agentMeta ? { agentMeta: incoming.agentMeta } : {}) };
    const data = record(event.data) ? event.data : {};
    const prefix = `team:${raw.chat_id}:${raw.generation}:${raw.run_id}`;
    let persistId: string | undefined;
    let resolvedContent: string | undefined;
    if (event.type === 'tool_result' || event.type === 'tool_result_full') {
      const ids = typeof data.toolUseId === 'string' ? [data.toolUseId] :
        Array.isArray(data.toolUseIds) ? data.toolUseIds.filter((id): id is string => typeof id === 'string' && !!id) : [];
      if (!ids.length) return;
      for (const id of ids) {
        const key = JSON.stringify([raw.generation, raw.run_id, id]);
        let result = state.results.get(key);
        if (!result) { result = { id: `${prefix}:result:${id}` }; state.results.set(key, result); }
        if (event.type === 'tool_result_full' && typeof data.fullText === 'string') result.fullText = data.fullText;
        if (event.type === 'tool_result') {
          const summary = data.summary ?? data.text ?? data.content;
          if (typeof summary === 'string') result.summary = summary;
        }
        this.attachAnchor(state, raw, result.id);
        state.events.push({ event: { ...event, data: { ...data, toolUseId: id, toolUseIds: [id] } },
          persistId: result.id, resolvedContent: result.fullText ?? result.summary ?? '', createdAt: Date.parse(raw.created_at),
          runId: raw.run_id, seq: raw.seq, eventIndex: 0, generation: raw.generation, engine: raw.engine });
      }
      return;
    }
    if (event.type === 'tool_use' && typeof data.toolUseId === 'string') {
      persistId = `${prefix}:tool:${data.toolUseId}`;
      state.textBlocks.delete(prefix);
    } else if (event.type === 'text') {
      // vendor 的 delta/final 可能只有 final 才带 UUID；用块边界保持同一展示标识。
      persistId = state.textBlocks.get(prefix) ?? `${prefix}:text:${raw.seq}:${state.events.length}`;
      state.textBlocks.set(prefix, persistId);
      if (data.isFinal === true || data.delta === false) state.textBlocks.delete(prefix);
      event.data = { ...data, blockId: persistId };
    } else if (event.type === 'thinking' && typeof data.blockId === 'string') {
      persistId = `${prefix}:thinking:${data.blockId}`;
      event.data = { ...data, blockId: persistId };
    } else if (event.type === 'done' || event.type === 'error') {
      persistId = `${prefix}:${event.type}:${raw.seq}`;
      state.textBlocks.delete(prefix);
    }
    this.attachAnchor(state, raw, persistId);
    state.events.push({ event, ...(persistId ? { persistId } : {}), ...(resolvedContent !== undefined ? { resolvedContent } : {}),
      createdAt: Date.parse(raw.created_at), runId: raw.run_id, seq: raw.seq, eventIndex: 0, generation: raw.generation, engine: raw.engine });
  }
}
