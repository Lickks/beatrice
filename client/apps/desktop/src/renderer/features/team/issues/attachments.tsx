/**
 * 附件：选文件 / 拖进来 / 粘贴 → 上传成控制面 blob（拿 blob_id 再随任务 / 评论 / 对话消息提交）；附件卡片点开是应用内预览（AttachmentPreview）。
 * 拖放和粘贴照 Multica use-file-drop-zone、extensions/file-upload：整个输入框都是投放区，拖着文件进来时描一圈虚线框。
 * 任务描述和评论上的附件卡片带删除（照 Multica DeleteAttachment：上传者本人或 owner / admin），只摘掉附件、不删文件本身。
 */
import { Paperclip, X } from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type DragEvent, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';

import { decodeTeamError, teamApi } from '../api';
import type { PreviewFile } from './AttachmentPreview';
import { useIssueCatalog } from './catalog';
import type { TeamAttachment, TeamMember } from './types';

// 预览（看图层、pdf.js、隔离页）点开时才加载
const AttachmentPreview = lazy(() => import('./AttachmentPreview').then((m) => ({ default: m.AttachmentPreview })));

export interface UploadedBlob {
  id: string;
  filename: string;
  size_bytes: number;
  content_type: string;
}

/**
 * 粘贴超过这么多字的纯文本变成 `pasted-text.txt` 附件（照 Multica paste-as-file PASTE_AS_FILE_THRESHOLD）。
 * 和 Multica 一样只有对话输入框这样做：描述里长段粘贴就是内容本身，评论是要给人在讨论里读的。
 */
export const PASTE_AS_FILE_THRESHOLD = 4000;
export const PASTED_TEXT_FILENAME = 'pasted-text.txt';

export function pastedTextFile(text: string): File {
  return new File([text], PASTED_TEXT_FILENAME, { type: 'text/plain' });
}

function toBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

export async function uploadFiles(spaceId: string, files: File[]): Promise<UploadedBlob[]> {
  const out: UploadedBlob[] = [];
  for (const file of files) {
    out.push(
      await teamApi.upload<UploadedBlob>(spaceId, {
        filename: file.name,
        contentType: file.type || 'application/octet-stream',
        base64: await toBase64(file),
      }),
    );
  }
  return out;
}

/** 同一次粘贴 / 拖放里同一个文件可能出现两次（照 Multica dedupFiles） */
export function dedupFiles(files: ArrayLike<File>): File[] {
  const seen = new Set<string>();
  return Array.from(files).filter((f) => {
    const key = `${f.name}\0${f.size}\0${f.type}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * 上传状态：`upload` 返回传好的 blob（失败返回空数组、错误写进 error）。结果交给调用方的回调写去哪里由调用方定，
 * 组件卸载了也照样落地（评论草稿靠这个在关掉回复框后仍收到附件，照 Multica upload-coordinator）。
 */
export function useUploads(spaceId: string) {
  const [pending, setPending] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const upload = useCallback(
    async (files: File[]): Promise<UploadedBlob[]> => {
      if (!files.length) return [];
      setPending((n) => n + 1);
      try {
        const out = await uploadFiles(spaceId, files);
        setError(null);
        return out;
      } catch (e) {
        setError(decodeTeamError(e).message);
        return [];
      } finally {
        setPending((n) => n - 1);
      }
    },
    [spaceId],
  );
  return { busy: pending > 0, error, upload };
}

/** 照 Multica useFileDropZone：拖着文件进来时 isDragOver；编辑器自己处理过的 drop（defaultPrevented）不再重复上传 */
export function useFileDropZone(onDrop: (files: File[]) => void, enabled = true) {
  const [isDragOver, setIsDragOver] = useState(false);
  const onDropRef = useRef(onDrop);
  onDropRef.current = onDrop;
  useEffect(() => {
    if (!enabled) return;
    const clear = () => setIsDragOver(false);
    document.addEventListener('drop', clear);
    document.addEventListener('dragend', clear);
    return () => {
      document.removeEventListener('drop', clear);
      document.removeEventListener('dragend', clear);
    };
  }, [enabled]);
  const dropZoneProps = {
    onDragEnter: (e: DragEvent) => {
      e.preventDefault();
      if (enabled && e.dataTransfer.types.includes('Files')) setIsDragOver(true);
    },
    onDragOver: (e: DragEvent) => e.preventDefault(),
    onDragLeave: (e: DragEvent) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node)) setIsDragOver(false);
    },
    onDrop: (e: DragEvent) => {
      const handled = e.nativeEvent.defaultPrevented;
      e.preventDefault();
      setIsDragOver(false);
      if (handled || !enabled) return;
      const files = dedupFiles(e.dataTransfer?.files ?? []);
      if (files.length) onDropRef.current(files);
    },
  };
  return { isDragOver: enabled && isDragOver, dropZoneProps };
}

/** 拖着文件悬在投放区上时的虚线框（照 Multica FileDropOverlay）；父元素要 relative */
export function FileDropOverlay() {
  return <div className="pointer-events-none absolute inset-0 z-10 rounded-[inherit] border border-dashed border-[var(--text-tertiary)] bg-[var(--surface-hover-soft)]" data-file-drop-overlay />;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** 草稿里的待提交附件：上传按钮 + 已传列表（可移除）。拖放、粘贴由外层输入框接，同一个 uploads */
export function AttachmentDraft({
  value,
  onChange,
  uploads,
  onPick,
}: {
  value: UploadedBlob[];
  onChange: (v: UploadedBlob[]) => void;
  uploads: { busy: boolean; error: string | null };
  /** 选好的文件（调用方上传并把结果加进 value） */
  onPick: (files: File[]) => void;
}) {
  const { t } = useTranslation('teamIssues');
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <input
        ref={input}
        type="file"
        multiple
        hidden
        aria-label={t('attachment.add')}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = '';
          if (files.length) onPick(files);
        }}
      />
      <button
        type="button"
        disabled={uploads.busy}
        aria-label={t('attachment.add')}
        title={t('attachment.add')}
        className="flex h-7 items-center gap-1 rounded-md px-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
        onClick={() => input.current?.click()}
      >
        <Paperclip className="h-3.5 w-3.5" />
        {uploads.busy ? t('attachment.uploading') : null}
      </button>
      {value.map((b) => (
        <span key={b.id} className="inline-flex items-center gap-1 rounded-md bg-[var(--surface-chip)] px-1.5 py-0.5 text-xs" data-draft-attachment={b.filename}>
          {b.filename}
          <button type="button" aria-label={t('action.delete')} onClick={() => onChange(value.filter((x) => x.id !== b.id))}>
            <X className="h-3 w-3" />
          </button>
        </span>
      ))}
      {uploads.error && <span className="text-xs text-[var(--error-fg)]">{uploads.error}</span>}
    </div>
  );
}

/** 附件预览弹窗。弹窗是 portal，React 事件仍沿组件树冒泡到评论卡片（右键菜单、点击编辑描述），在这里截住 */
export function AttachmentPreviewLayer({ file, onClose }: { file: PreviewFile; onClose: () => void }) {
  const stop = (e: SyntheticEvent) => e.stopPropagation();
  return (
    <div className="contents" onClick={stop} onContextMenu={stop} onKeyDown={stop} onPointerUp={stop} onMouseDown={stop}>
      <Suspense fallback={null}>
        <AttachmentPreview file={file} onClose={onClose} />
      </Suspense>
    </div>
  );
}

/** 照 Multica DeleteAttachment：上传者本人，或团队空间 owner / admin */
export function canDeleteAttachment(a: TeamAttachment, me: TeamMember | undefined): boolean {
  if (!me) return false;
  return (a.uploader_type === 'member' && a.uploader_id === me.user_id) || me.role === 'owner' || me.role === 'admin';
}

/** 任务 / 评论附件卡片的删除：确认后 DELETE，成功回调 onDeleted（重取），失败交给 onError */
export function useAttachmentRemoval(onDeleted: () => void, onError: (message: string) => void) {
  const { t } = useTranslation('teamIssues');
  const { me } = useIssueCatalog();
  const dialog = useOptionalConfirmDialog();
  return {
    canDelete: (a: TeamAttachment) => canDeleteAttachment(a, me),
    onDelete: async (a: TeamAttachment) => {
      const ok = dialog
        ? await dialog.confirm({
            title: t('attachment.deleteTitle'),
            description: t('attachment.deleteDescription', { name: a.filename }),
            confirmText: t('action.delete'),
            confirmVariant: 'destructive',
          })
        : true;
      if (!ok) return;
      try {
        await teamApi.del(`/team/v1/attachments/${a.id}`);
        onDeleted();
      } catch (e) {
        onError(decodeTeamError(e).message);
      }
    },
  };
}

export function AttachmentCards({
  attachments,
  canDelete,
  onDelete,
}: {
  attachments: TeamAttachment[];
  canDelete?: (a: TeamAttachment) => boolean;
  onDelete?: (a: TeamAttachment) => void;
}) {
  const { t } = useTranslation('teamIssues');
  const [preview, setPreview] = useState<PreviewFile | null>(null);
  if (!attachments.length) return null;
  return (
    <div className="mt-1.5 flex flex-wrap gap-1.5">
      {attachments.map((a) => (
        <span key={a.id} className="group/att flex max-w-[240px] items-center rounded-md border border-[var(--border-default)] text-xs" data-attachment-id={a.id}>
          <button
            type="button"
            className="flex min-w-0 items-center gap-1.5 rounded-md px-2 py-1 hover:bg-[var(--surface-hover)]"
            onClick={() => setPreview(a)}
            title={a.filename}
          >
            <Paperclip className="h-3.5 w-3.5 shrink-0" />
            <span className="min-w-0 truncate">{a.filename}</span>
            <span className="shrink-0 text-[var(--text-tertiary)]">{formatSize(a.size_bytes)}</span>
          </button>
          {onDelete && canDelete?.(a) && (
            <button
              type="button"
              aria-label={t('attachment.delete', { name: a.filename })}
              title={t('attachment.delete', { name: a.filename })}
              className="mr-1 shrink-0 rounded p-0.5 text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
              onClick={() => onDelete(a)}
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </span>
      ))}
      {preview && <AttachmentPreviewLayer file={preview} onClose={() => setPreview(null)} />}
    </div>
  );
}
