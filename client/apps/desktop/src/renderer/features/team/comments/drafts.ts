/**
 * 评论和对话输入框草稿（照 Multica comment-draft-store / chat-input）：正文 + 批注 + 回复目标 + 已传好的附件（照 Multica draft-upload），只存在本机 localStorage（打字时内存立即更新，隔 500ms 合并写一次；发送 / 清空 / 关窗口前立即写），
 * 按「团队空间 + 任务 + 回复目标 / 正在编辑的评论」分键，30 天没动的丢掉。退出登录清掉全部；团队空间删了、我被移出 / 离开时清掉那个空间的。
 *
 *   const key = draftKeys.reply(spaceId, issueId, rootId);
 *   const draft = useCommentDraft(key);
 *   commentDrafts.setContent(key, markdown);
 */
import { useSyncExternalStore } from 'react';

import type { UploadedBlob } from '../issues/attachments';
import { MAX_REPLY_ANNOTATIONS, normalizeReplyAnnotations, type ReplyAnnotation } from './annotations';

export interface CommentDraft {
  /** 正文 Markdown（提及是结构化链接） */
  content: string;
  annotations: ReplyAnnotation[];
  /** 回复草稿：第一条评论批注确定具体回复哪条（可以是嵌套回复） */
  replyTarget?: { commentId: string; actorName: string };
  /** 已上传、还没随评论发出的附件；上传中的不进草稿，刷新时就没了（照 Multica 丢掉刷新前没传完的） */
  attachments: UploadedBlob[];
  updatedAt: number;
}

export const draftKeys = {
  /** 任务底部的新评论（任务描述的批注也进这里） */
  new: (spaceId: string, issueId: string) => `${spaceId}:new:${issueId}`,
  /** 某条讨论里的回复 */
  reply: (spaceId: string, issueId: string, rootId: string) => `${spaceId}:reply:${issueId}:${rootId}`,
  /** 编辑某条已发的评论（照 Multica edit 草稿；内容和原文一样时不存） */
  edit: (spaceId: string, issueId: string, commentId: string) => `${spaceId}:edit:${issueId}:${commentId}`,
  /** 对话输入框（照 Multica chat-input 按会话存草稿）：scope 是对话 id，新对话是 `new`，任务页分栏的新对话是 `new:dock` */
  chat: (spaceId: string, scope: string) => `${spaceId}:chat:${scope}`,
};

const STORAGE_KEY = 'beatrice.team.commentDrafts.v1';
const TTL_MS = 30 * 24 * 60 * 60 * 1000;
const EMPTY: CommentDraft = { content: '', annotations: [], attachments: [], updatedAt: 0 };

const isBlob = (b: unknown): b is UploadedBlob =>
  typeof b === 'object' && b !== null && typeof (b as UploadedBlob).id === 'string' && typeof (b as UploadedBlob).filename === 'string';
const isEmpty = (d: Pick<CommentDraft, 'content' | 'annotations' | 'attachments'>) =>
  !d.content.trim() && !d.annotations.length && !d.attachments.length;

function load(): Record<string, CommentDraft> {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') as Record<string, Partial<CommentDraft>>;
    const cutoff = Date.now() - TTL_MS;
    const out: Record<string, CommentDraft> = {};
    for (const [k, v] of Object.entries(raw)) {
      const annotations = normalizeReplyAnnotations(v?.annotations);
      const content = typeof v?.content === 'string' ? v.content : '';
      const attachments = Array.isArray(v?.attachments) ? v.attachments.filter(isBlob) : [];
      if (typeof v?.updatedAt !== 'number' || v.updatedAt < cutoff || isEmpty({ content, annotations, attachments })) continue;
      out[k] = { content, annotations, replyTarget: annotations.length ? v.replyTarget : undefined, attachments, updatedAt: v.updatedAt };
    }
    return out;
  } catch {
    return {};
  }
}

let drafts: Record<string, CommentDraft> | null = null;
const listeners = new Set<() => void>();
const all = () => (drafts ??= load());
/** 每清空（发出 / 丢弃）一次加一：清空前开始的上传传完后不再落进新草稿（照 Multica upload-coordinator 的代次校验） */
const generations = new Map<string, number>();

/** 打字时的落盘间隔：内存和输入框立刻更新，localStorage 最多隔这么久写一次 */
const PERSIST_DELAY_MS = 500;
let persistTimer: ReturnType<typeof setTimeout> | undefined;
let dirty = false;

/** 把内存里的草稿写进 localStorage（有改动才写）；发送 / 清空 / 关窗口时立即调 */
export function flushCommentDrafts() {
  clearTimeout(persistTimer);
  persistTimer = undefined;
  if (!dirty || !drafts) return;
  dirty = false;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(drafts));
  } catch {
    // 存不下就只留在内存
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', flushCommentDrafts);
  window.addEventListener('pagehide', flushCommentDrafts);
  document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && flushCommentDrafts());
}

/** `defer`：打字这种高频写入，监听者立刻通知，落盘延后合并 */
function save(map: Record<string, CommentDraft>, defer = false) {
  drafts = map;
  dirty = true;
  if (!defer) flushCommentDrafts();
  else persistTimer ??= setTimeout(flushCommentDrafts, PERSIST_DELAY_MS);
  listeners.forEach((l) => l());
}

function write(key: string, next: Omit<CommentDraft, 'updatedAt'>, defer = false) {
  const map = { ...all() };
  if (isEmpty(next)) delete map[key];
  else map[key] = { ...next, replyTarget: next.annotations.length ? next.replyTarget : undefined, updatedAt: Date.now() };
  save(map, defer);
}

export const commentDrafts = {
  get: (key: string): CommentDraft => all()[key] ?? EMPTY,
  setContent(key: string, content: string) {
    const cur = this.get(key);
    if (cur.content !== content) write(key, { ...cur, content }, true);
  },
  /** 超过 20 条返回 false；同一处引用再加一次就是改意见 */
  addAnnotation(key: string, annotation: ReplyAnnotation): boolean {
    const cur = this.get(key);
    if (cur.annotations.length >= MAX_REPLY_ANNOTATIONS) return false;
    const isReply = key.includes(':reply:');
    write(key, {
      ...cur,
      annotations: [...cur.annotations, annotation],
      replyTarget:
        cur.replyTarget ?? (isReply ? { commentId: annotation.sourceCommentId, actorName: annotation.sourceActorName } : undefined),
    });
    return true;
  },
  updateAnnotation(key: string, id: string, note: string) {
    const cur = this.get(key);
    write(key, { ...cur, annotations: cur.annotations.map((a) => (a.id === id ? { ...a, note } : a)) });
  },
  removeAnnotation(key: string, id: string) {
    const cur = this.get(key);
    write(key, { ...cur, annotations: cur.annotations.filter((a) => a.id !== id) });
  },
  /** 这份草稿当前的代次；上传开始时记下，传完交给 addAttachments */
  generation: (key: string): number => generations.get(key) ?? 0,
  /** 传好的附件进草稿；草稿在上传期间被清空过（代次变了）就丢掉 */
  addAttachments(key: string, blobs: UploadedBlob[], generation: number) {
    if (!blobs.length || generation !== this.generation(key)) return;
    const cur = this.get(key);
    write(key, { ...cur, attachments: [...cur.attachments, ...blobs] });
  },
  /** 整体换掉附件列表（输入框里增删附件都是给整份新列表） */
  setAttachments(key: string, attachments: UploadedBlob[]) {
    const cur = this.get(key);
    write(key, { ...cur, attachments });
  },
  removeAttachment(key: string, id: string) {
    const cur = this.get(key);
    write(key, { ...cur, attachments: cur.attachments.filter((a) => a.id !== id) });
  },
  clear(key: string) {
    generations.set(key, this.generation(key) + 1);
    if (all()[key]) write(key, { content: '', annotations: [], attachments: [] });
  },
  /** 退出登录（照 Multica clearClientSessionData） */
  clearAll() {
    save({});
  },
  /** 团队空间删了 / 我不在里面了（照 Multica clearWorkspaceStorage） */
  clearSpace(spaceId: string) {
    const map = all();
    const kept = Object.fromEntries(Object.entries(map).filter(([k]) => !k.startsWith(`${spaceId}:`)));
    if (Object.keys(kept).length !== Object.keys(map).length) save(kept);
  },
};

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useCommentDraft(key: string): CommentDraft {
  return useSyncExternalStore(subscribe, () => commentDrafts.get(key));
}

/** 批注计数浮层「点引用回到原位」：每份草稿由所在讨论 / 描述登记一个定位函数。 */
const editors = new Map<string, (id: string) => boolean>();

export function registerAnnotationEditor(key: string, edit: (id: string) => boolean): () => void {
  editors.set(key, edit);
  return () => {
    if (editors.get(key) === edit) editors.delete(key);
  };
}

export function editAnnotationAtSource(key: string, id: string): boolean {
  return editors.get(key)?.(id) ?? false;
}

/** 测试用：丢掉内存缓存（含还没落盘的改动），下次从 localStorage 重读。要模拟「关窗口再打开」先调 flushCommentDrafts。 */
export function resetCommentDraftsForTest() {
  clearTimeout(persistTimer);
  persistTimer = undefined;
  dirty = false;
  drafts = null;
}
