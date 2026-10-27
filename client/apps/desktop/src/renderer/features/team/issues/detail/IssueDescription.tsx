/**
 * 任务详情的描述块（照 Multica issue-detail 描述区）：
 * - 点描述进编辑（和新建任务同一个所见即所得编辑器）；停笔 1.5 秒自动保存（Multica ContentEditor debounceMs），
 *   离开页面、关窗前补存（flushPendingOnUnmount）；Ctrl/Cmd+Enter、Esc 或「完成」存完收起
 * - 你改的期间别人也改了描述：不覆盖、不丢你的版本，出「服务端版本 / 我的版本」对比二选一（RevisionConflict）
 * - 下方一行：任务本身的表情回应、加表情、加附件（Multica ReactionBar + FileUploadButton），编辑中也能加附件；
 *   再下面是描述附件卡片，上传者或 owner / admin 可删，点开应用内预览
 * - 文件拖到描述区上、或在编辑中粘贴，直接挂成任务附件（照 Multica 描述编辑器 file-upload + useFileDropZone）
 */
import { Paperclip, SmilePlus } from 'lucide-react';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { decodeTeamError, teamApi } from '../../api';
import { AnnotatableDescription } from '../../comments/AnnotatableDescription';
import { AttachmentCards, FileDropOverlay, uploadFiles, useAttachmentRemoval, useFileDropZone } from '../attachments';
import { useIssueCatalog } from '../catalog';
import type { TeamIssue } from '../types';
import { EmojiPicker, Reactions } from './Reactions';
import { RevisionConflictCompare, saveTextField } from './RevisionConflict';

const CommentEditor = lazy(() => import('../../comments/CommentEditor').then((m) => ({ default: m.CommentEditor })));

/** 停笔多久自动保存（照 Multica 描述编辑器 debounceMs） */
export const DESCRIPTION_AUTOSAVE_MS = 1500;

export function IssueDescription({
  issue,
  onIssue,
  onReload,
  onError,
}: {
  issue: TeamIssue;
  /** 服务端返回的最新任务（保存成功或冲突时取到的） */
  onIssue: (next: TeamIssue) => void;
  /** 附件 / 表情变了，重取任务 */
  onReload: () => void;
  onError: (message: string | null) => void;
}) {
  const { t } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const meId = catalog.me?.user_id;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [conflict, setConflict] = useState(false);
  /** 换成服务端版本时重挂编辑器（它只认初始内容） */
  const [editorKey, setEditorKey] = useState(0);
  const [uploading, setUploading] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const removal = useAttachmentRemoval(onReload, onError);

  const latest = useRef(issue);
  latest.current = issue;
  /**
   * base：开始改（或上次存成）时服务端的描述；dirty：还没存的本地版本；chain：保存排队，一次一个（照 Multica queueDescriptionSave）。
   * 回调都放 ref 里，卸载时补存用的是最后一次的值。
   */
  const s = useRef({
    base: '',
    dirty: null as string | null,
    conflict: false,
    timer: undefined as ReturnType<typeof setTimeout> | undefined,
    chain: Promise.resolve(true),
  });
  const cb = useRef({ onIssue, onError });
  cb.current = { onIssue, onError };

  /** 存掉还没存的本地版本；返回是否已经没有待存的（冲突、出错时为 false） */
  const flush = () => {
    const st = s.current;
    clearTimeout(st.timer);
    st.chain = st.chain.then(async () => {
      const value = st.dirty;
      if (value === null) return true;
      if (st.conflict) return false;
      try {
        const r = await saveTextField(latest.current, 'description', value, st.base);
        latest.current = r.issue;
        cb.current.onIssue(r.issue);
        if (r.conflict) {
          st.conflict = true;
          setConflict(true);
          return false;
        }
        st.base = r.issue.description ?? '';
        if (st.dirty === value) st.dirty = null;
        cb.current.onError(null);
        return st.dirty === null;
      } catch (e) {
        cb.current.onError(decodeTeamError(e).message);
        return false;
      }
    });
    return st.chain;
  };

  // 离开页面（切任务、切页面）和关窗前补存
  useEffect(() => {
    const onHide = () => void flush();
    window.addEventListener('pagehide', onHide);
    return () => {
      window.removeEventListener('pagehide', onHide);
      void flush();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const startEditing = () => {
    const st = s.current;
    st.base = issue.description ?? '';
    st.dirty = null;
    st.conflict = false;
    setConflict(false);
    setDraft(st.base);
    setEditorKey((k) => k + 1);
    setEditing(true);
  };
  const onChange = (md: string) => {
    const st = s.current;
    setDraft(md);
    st.dirty = md;
    clearTimeout(st.timer);
    st.timer = setTimeout(() => void flush(), DESCRIPTION_AUTOSAVE_MS);
  };
  const finish = async () => {
    if (await flush()) setEditing(false);
  };
  const adoptServer = () => {
    const st = s.current;
    const server = latest.current.description ?? '';
    st.base = server;
    st.dirty = null;
    st.conflict = false;
    setConflict(false);
    setDraft(server);
    setEditorKey((k) => k + 1);
  };
  const keepLocal = () => {
    const st = s.current;
    st.base = latest.current.description ?? '';
    st.dirty = draft;
    st.conflict = false;
    setConflict(false);
    void flush();
  };

  const react = async (emoji: string, mine: boolean) => {
    try {
      await (mine
        ? teamApi.del(`/team/v1/issues/${issue.id}/reactions`, { emoji })
        : teamApi.post(`/team/v1/issues/${issue.id}/reactions`, { emoji }));
      onError(null);
      onReload();
    } catch (e) {
      onError(decodeTeamError(e).message);
    }
  };
  const attach = async (files: File[]) => {
    setUploading(true);
    try {
      const blobs = await uploadFiles(issue.space_id, files);
      // attachment_ids 是追加；不带 expected_revision，正在改的描述按内容判冲突，不受它影响
      onIssue(await teamApi.patch<TeamIssue>(`/team/v1/issues/${issue.id}`, { attachment_ids: blobs.map((b) => b.id) }));
      onError(null);
    } catch (e) {
      onError(decodeTeamError(e).message);
    } finally {
      setUploading(false);
    }
  };

  const drop = useFileDropZone((files) => void attach(files));

  const reactions = issue.reactions ?? [];
  return (
    <div className="relative mt-3 rounded-md" {...drop.dropZoneProps}>
      {drop.isDragOver && <FileDropOverlay />}
      {editing ? (
        <div className="flex flex-col gap-1">
          {/* 和新建任务的描述同一个所见即所得编辑器；停笔自动保存，Ctrl/Cmd+Enter、Esc 存完收起 */}
          <div className="rounded-md border border-[var(--border-default)] bg-[var(--chat-input-bg)] focus-within:border-[var(--chat-input-border-focus)]">
            <Suspense fallback={<div className="min-h-[160px]" />}>
              <CommentEditor
                key={editorKey}
                lists
                autoFocus
                initial={draft}
                label={t('field.description')}
                className="max-h-[60vh] min-h-[160px] overflow-y-auto p-2"
                onChange={onChange}
                onFiles={(files) => void attach(files)}
                onTrigger={() => {}}
                onKeyDown={(e) => {
                  if ((e.key === 'Enter' && (e.metaKey || e.ctrlKey)) || e.key === 'Escape') {
                    void finish();
                    return true;
                  }
                  return false;
                }}
              />
            </Suspense>
          </div>
          {conflict && (
            <RevisionConflictCompare
              field="description"
              serverValue={issue.description ?? ''}
              localValue={draft}
              onUseServer={adoptServer}
              onKeepLocal={keepLocal}
            />
          )}
          <div className="flex justify-end">
            <button
              type="button"
              className="h-7 rounded-md bg-[var(--accent-cta-bg)] px-2 text-xs text-[var(--accent-pure-cta-fg)]"
              onClick={() => void finish()}
            >
              {t('detail.doneEditing')}
            </button>
          </div>
        </div>
      ) : (
        <div
          role="button"
          tabIndex={0}
          aria-label={t('detail.editDescription')}
          // 正文和编辑器（richMarkdown）、Solo 消息正文同一档：15px / 1.6
          className="block w-full cursor-text rounded-md p-1 text-left hover:bg-[var(--surface-hover-soft)] [&_[data-comment-content]>div]:text-15 [&_[data-comment-content]>div]:leading-[1.6]"
          onClick={(e) => {
            // 点链接 / 提及，或刚拖选完文字（要批注）时不进编辑
            if ((e.target as HTMLElement).closest('a, [role="link"]') || window.getSelection()?.toString().trim()) return;
            startEditing();
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && e.target === e.currentTarget) startEditing();
          }}
        >
          {issue.description ? (
            <AnnotatableDescription issue={issue} />
          ) : (
            <span className="text-sm text-[var(--text-tertiary)]">{t('create.descriptionPlaceholder')}</span>
          )}
        </div>
      )}
      <AttachmentCards attachments={issue.attachments ?? []} {...removal} />
      <div className="mt-2 flex flex-wrap items-center gap-1" data-issue-reactions>
        <Reactions reactions={reactions} meId={meId} onToggle={(e, mine) => void react(e, mine)} className="" />
        <EmojiPicker
          onPick={(e) => void react(e, reactions.some((r) => r.emoji === e && r.actor_type === 'member' && r.actor_id === meId))}
          trigger={
            <button
              type="button"
              aria-label={t('detail.reactIssue')}
              title={t('detail.reactIssue')}
              className="rounded-md p-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
            >
              <SmilePlus className="h-4 w-4" />
            </button>
          }
        />
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          aria-label={t('attachment.add')}
          onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            e.target.value = '';
            if (files.length) void attach(files);
          }}
        />
        <button
          type="button"
          disabled={uploading}
          aria-label={t('attachment.add')}
          title={t('attachment.add')}
          className="flex items-center gap-1 rounded-md p-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
          onClick={() => fileInput.current?.click()}
        >
          <Paperclip className="h-4 w-4" />
          {uploading ? t('attachment.uploading') : null}
        </button>
      </div>
    </div>
  );
}
