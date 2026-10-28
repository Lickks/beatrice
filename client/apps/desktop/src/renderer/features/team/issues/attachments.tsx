/**
 * 附件：选文件 / 拖进来 / 粘贴 → 上传成控制面 blob（拿 blob_id 再随任务 / 评论 / 对话消息提交）；附件卡片点开是应用内预览（AttachmentPreview）。
 * 拖放和粘贴照 Multica use-file-drop-zone、extensions/file-upload：整个输入框都是投放区，拖着文件进来时描一圈虚线框。
 * 任务描述和评论上的附件卡片带删除（照 Multica DeleteAttachment：上传者本人或 owner / admin），只摘掉附件、不删文件本身。
 * 图片附件原位显示成缩略图（点开是看图层），其余是文件卡片；两种都带「下载」（弹另存为）。
 * 任务页 / 对话用 PreviewSequenceProvider 把一页里的附件排成一串，打开任意一个都能翻上一个 / 下一个（照 Multica PreviewSequenceProvider）。
 * 待发条（评论草稿、新建任务弹窗）上传好的图片同样显示缩略图。
 */
import { Download, Paperclip, X } from 'lucide-react';
import {
  createContext,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type DragEvent,
  type ReactNode,
  type SyntheticEvent,
} from 'react';
import { useTranslation } from 'react-i18next';

import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { toast } from '@/lib/toast';

import { decodeTeamError, teamApi } from '../api';
import type { PreviewSequence } from './AttachmentPreview';
import { rememberLocalBlob, useImageThumb } from './attachmentMedia';
import { ImageThumb } from './attachmentThumb';
import { useIssueCatalog } from './catalog';
import { isThumbnailable, previewKind, type PreviewFile } from './previewKind';
import type { TeamAttachment, TeamMember } from './types';

// 预览（看图层、pdf.js、隔离页）点开时才加载
const AttachmentPreview = lazy(() => import('./AttachmentPreview').then((m) => ({ default: m.AttachmentPreview })));

export interface UploadedBlob {
  id: string;
  filename: string;
  size_bytes: number;
  content_type: string;
  /** 从正文粘贴 / 拖入嵌进去的（评论草稿里用来区分「正文里的」和「附件小条里的」） */
  embedded?: boolean;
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
    const blob = await teamApi.upload<UploadedBlob>(spaceId, {
      filename: file.name,
      contentType: file.type || 'application/octet-stream',
      base64: await toBase64(file),
    });
    // 刚传的图直接拿本机文件做缩略图，不从服务端读回来
    rememberLocalBlob(blob.id, file);
    out.push(blob);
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
        <DraftItem key={b.id} blob={b} onRemove={() => onChange(value.filter((x) => x.id !== b.id))} />
      ))}
      {uploads.error && <span className="text-xs text-[var(--error-fg)]">{uploads.error}</span>}
    </div>
  );
}

function DraftItem({ blob, onRemove }: { blob: UploadedBlob; onRemove: () => void }) {
  const { t } = useTranslation('teamIssues');
  const file: PreviewFile = { blob_id: blob.id, filename: blob.filename, content_type: blob.content_type, size_bytes: blob.size_bytes };
  const image = isThumbnailable(file);
  const { ref, thumb } = useImageThumb(blob.id, blob.content_type, image);
  const [open, setOpen] = useState(false);
  const remove = (
    <button type="button" aria-label={t('action.delete')} onClick={onRemove}>
      <X className="h-3 w-3" />
    </button>
  );
  if (image && thumb.state !== 'failed')
    return (
      <span className="group/draft relative inline-flex" data-draft-attachment={blob.filename}>
        <ImageThumb file={file} thumb={thumb} innerRef={ref} variant="chip" onOpen={() => setOpen(true)} />
        <span className="absolute -right-1 -top-1 flex h-4 w-4 items-center justify-center rounded-full border border-[var(--border-default)] bg-[var(--surface-chip)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]">{remove}</span>
        {open && <AttachmentPreviewLayer file={file} onClose={() => setOpen(false)} />}
      </span>
    );
  return (
    <span className="inline-flex items-center gap-1 rounded-md bg-[var(--surface-chip)] px-1.5 py-0.5 text-xs" data-draft-attachment={blob.filename}>
      {blob.filename}
      {remove}
    </span>
  );
}

/** 附件预览弹窗。弹窗是 portal，React 事件仍沿组件树冒泡到评论卡片（右键菜单等），在这里截住 */
export function AttachmentPreviewLayer({ file, onClose, sequence }: { file: PreviewFile; onClose: () => void; sequence?: PreviewSequence }) {
  const stop = (e: SyntheticEvent) => e.stopPropagation();
  return (
    <div className="contents" onClick={stop} onContextMenu={stop} onKeyDown={stop} onPointerUp={stop} onMouseDown={stop}>
      <Suspense fallback={null}>
        <AttachmentPreview file={file} onClose={onClose} sequence={sequence} />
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

export interface SequenceFile extends PreviewFile {
  id: string;
}

const OpenAtContext = createContext<((id: string) => boolean) | null>(null);

/**
 * 一页里的附件排成一串（任务页：描述 + 每条评论；对话：每条消息）。串里能预览的附件点开后用同一个预览弹窗，可翻上一个 / 下一个，
 * 到头 / 到尾禁用不绕回。打开时冻结这一串——新评论、流式回复不断进来，翻页中的「3 / 7」不能跟着变。
 */
export function PreviewSequenceProvider({ items, children }: { items: SequenceFile[]; children: ReactNode }) {
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const [open, setOpen] = useState<{ list: SequenceFile[]; index: number } | null>(null);
  const openAt = useCallback((id: string) => {
    const list = itemsRef.current.filter((f) => previewKind(f.filename, f.content_type) !== null);
    const index = list.findIndex((f) => f.id === id);
    if (index < 0) return false;
    setOpen({ list, index });
    return true;
  }, []);
  const current = open?.list[open.index];
  const sequence: PreviewSequence | undefined = open
    ? {
        index: open.index,
        total: open.list.length,
        onPrev: open.index > 0 ? () => setOpen({ ...open, index: open.index - 1 }) : undefined,
        onNext: open.index < open.list.length - 1 ? () => setOpen({ ...open, index: open.index + 1 }) : undefined,
      }
    : undefined;
  return (
    <OpenAtContext.Provider value={openAt}>
      {children}
      {current && <AttachmentPreviewLayer key={current.id} file={current} sequence={sequence} onClose={() => setOpen(null)} />}
    </OpenAtContext.Provider>
  );
}

/** 附件卡片上的「下载」：弹另存为，存好提示一下，取消不提示 */
function useDownload() {
  const { t } = useTranslation('teamIssues');
  return (file: Pick<PreviewFile, 'blob_id' | 'filename'>) =>
    void teamApi.saveBlob(file.blob_id, file.filename).then(
      (saved) => saved && toast.success(t('attachment.downloaded')),
      (e) => toast.error(decodeTeamError(e).message),
    );
}

const CARD_ICON_BUTTON = 'shrink-0 rounded p-0.5 text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]';

function AttachmentItem({
  a,
  onOpen,
  canDelete,
  onDelete,
}: {
  a: TeamAttachment;
  onOpen: () => void;
  canDelete: boolean;
  onDelete?: (a: TeamAttachment) => void;
}) {
  const { t } = useTranslation('teamIssues');
  const download = useDownload();
  const image = isThumbnailable(a);
  const { ref, thumb } = useImageThumb(a.blob_id, a.content_type, image);
  const buttons = (
    <>
      <button type="button" aria-label={t('attachment.download')} title={t('attachment.download')} className={CARD_ICON_BUTTON} onClick={() => download(a)}>
        <Download className="h-3 w-3" />
      </button>
      {canDelete && onDelete && (
        <button type="button" aria-label={t('attachment.delete', { name: a.filename })} title={t('attachment.delete', { name: a.filename })} className={CARD_ICON_BUTTON} onClick={() => onDelete(a)}>
          <X className="h-3 w-3" />
        </button>
      )}
    </>
  );
  // 图片：缩略图原位铺开，文件名在下面一行，下载 / 删除悬停时浮在右上角
  if (image && thumb.state !== 'failed')
    return (
      <span className="group/att relative inline-flex max-w-[320px] flex-col gap-1 text-xs" data-attachment-id={a.id}>
        <ImageThumb file={a} thumb={thumb} innerRef={ref} variant="inline" onOpen={onOpen} />
        <span className="truncate text-[var(--text-tertiary)]">{a.filename}</span>
        <span className="absolute right-1 top-1 flex gap-0.5 rounded bg-[var(--surface-chip)] opacity-0 shadow-sm focus-within:opacity-100 group-hover/att:opacity-100">{buttons}</span>
      </span>
    );
  return (
    <span className="group/att flex max-w-[260px] items-center gap-0.5 rounded-md border border-[var(--border-default)] pr-1 text-xs" data-attachment-id={a.id}>
      <button type="button" className="flex min-w-0 items-center gap-1.5 rounded-md px-2 py-1 hover:bg-[var(--surface-hover)]" onClick={onOpen} title={a.filename}>
        <Paperclip className="h-3.5 w-3.5 shrink-0" />
        <span className="min-w-0 truncate">{a.filename}</span>
        <span className="shrink-0 text-[var(--text-tertiary)]">{formatSize(a.size_bytes)}</span>
      </button>
      {buttons}
    </span>
  );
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
  const openAt = useContext(OpenAtContext);
  const [preview, setPreview] = useState<PreviewFile | null>(null);
  if (!attachments.length) return null;
  return (
    <div className="mt-1.5 flex flex-wrap items-start gap-1.5">
      {attachments.map((a) => (
        <AttachmentItem key={a.id} a={a} onOpen={() => openAt?.(a.id) || setPreview(a)} canDelete={Boolean(canDelete?.(a))} onDelete={onDelete} />
      ))}
      {preview && <AttachmentPreviewLayer file={preview} onClose={() => setPreview(null)} />}
    </div>
  );
}
