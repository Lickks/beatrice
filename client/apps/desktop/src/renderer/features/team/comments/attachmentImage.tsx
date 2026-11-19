/**
 * 附件引用（`attachment://<blob_id>`）的显示：正文里的附件图片，读到之前 / 读不到时显示名字，点开应用内看图层。
 * 编辑器（richNodes）和只读渲染（issues/mentions）共用，不依赖 Tiptap。
 */
import { useAttachmentDownload } from '../issues/useAttachmentDownload';
import { Download, ImageIcon, Link2, Maximize2, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { teamApi } from '../api';
import { loadBlob } from '../blobCache';
import { AttachmentPreviewLayer } from '../issues/attachments';
import type { PreviewFile } from '../issues/AttachmentPreview';
import { TeamTip } from '../components/TeamTip';

const ATTACHMENT_SRC = /^attachment:\/\/([0-9A-Za-z_-]+)$/;

export const attachmentRef = (blobId: string) => `attachment://${blobId}`;
export const attachmentIdOf = (src: string | null | undefined): string | null => ATTACHMENT_SRC.exec(src ?? '')?.[1] ?? null;

// 字节缓存只存 Blob（见 ../blobCache）；object URL 由组件在 effect 里创建 / 回收。
const IMAGE_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
};

function imageType(name: string): string | undefined {
  return IMAGE_TYPES[name.split('.').pop()?.toLowerCase() ?? ''];
}

export function blobImageUrl(blobId: string, name: string): Promise<string> {
  return loadBlob(blobId, imageType(name)).then((blob) => URL.createObjectURL(blob));
}

/** 附件图片的可显示地址；还在读是 null，读不到是 'failed' */
export function useBlobImage(blobId: string | null, name: string): string | 'failed' | null {
  const [url, setUrl] = useState<string | 'failed' | null>(null);
  useEffect(() => {
    if (!blobId) return;
    let alive = true;
    let objectUrl: string | null = null;
    setUrl(null);
    loadBlob(blobId, imageType(name)).then(
      (blob) => {
        if (!alive) return;
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      },
      () => alive && setUrl('failed'),
    );
    return () => {
      alive = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [blobId, name]);
  return url;
}

export const previewFile = (blobId: string, filename: string): PreviewFile => ({
  blob_id: blobId,
  filename,
  content_type: '',
  size_bytes: 0,
});

const TOOL_BTN = 'flex h-6 w-6 items-center justify-center rounded text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]';

/** 把已显示的图片画到画布上，以 PNG 写进剪贴板（剪贴板只收 PNG） */
async function copyImageElement(img: HTMLImageElement) {
  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  canvas.getContext('2d')?.drawImage(img, 0, 0);
  const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!png) throw new Error('toBlob');
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
}

/**
 * 正文里的附件图片：读到之前显示名字，读不到也显示名字；点开应用内看图层。
 * 鼠标放上去出一排工具（照 Multica editor/attachment 的 image-toolbar）：查看、下载、复制链接、复制图片，`onDelete` 给了（编辑器里）再加删除。
 * 复制链接：附件图片复制的是 `![名字](attachment://<blob_id>)`（文件在对象存储里要登录才能取，没有公开地址；粘贴进别的描述 / 评论就是同一张图）。
 */
export function AttachmentImage({ src, alt, selected, onDelete }: { src: string; alt: string; selected?: boolean; onDelete?: () => void }) {
  const { t } = useTranslation('teamIssues');
  const blobId = attachmentIdOf(src);
  const loaded = useBlobImage(blobId, alt);
  const [open, setOpen] = useState(false);
  const img = useRef<HTMLImageElement>(null);
  const { downloading, download } = useAttachmentDownload(`blob:${blobId ?? ""}`);
  const url = blobId ? loaded : src;
  const tool = (label: string, icon: ReactNode, run: () => void, disabled = false) => (
    <TeamTip text={label}>
      <button type="button" disabled={disabled} aria-label={label} className={TOOL_BTN} onClick={run}>
        {icon}
      </button>
    </TeamTip>
  );
  const copy = (text: string) =>
    navigator.clipboard.writeText(text).then(
      () => toast.success(t('image.linkCopied')),
      () => toast.error(t('image.copyLinkFailed')),
    );
  return (
    <>
      {url === 'failed' || url === null ? (
        <span className="inline-flex h-16 w-24 items-center justify-center rounded-md bg-[var(--surface-chip)] px-1 text-xs text-[var(--text-tertiary)]">{alt || '…'}</span>
      ) : (
        <span className="group/img relative inline-block max-w-full align-bottom">
          <img
            ref={img}
            src={url}
            alt={alt}
            draggable={false}
            data-description-image=""
            className={cn('max-h-[480px] max-w-full cursor-zoom-in rounded-md', selected && 'ring-2 ring-[var(--accent-cta-bg)]')}
            onClick={() => blobId && setOpen(true)}
          />
          <span
            data-image-toolbar=""
            className="absolute right-2 top-2 flex items-center gap-0.5 rounded-md border border-[var(--border-default)] bg-[var(--surface-elevated)] p-0.5 opacity-0 shadow-[var(--shadow-menu)] focus-within:opacity-100 group-hover/img:opacity-100"
            onMouseDown={(e) => e.preventDefault()}
          >
            {blobId && tool(t('image.view'), <Maximize2 className="h-3.5 w-3.5" />, () => setOpen(true))}
            {blobId &&
              tool(t(downloading ? 'attachment.downloading' : 'image.download'), <Download className="h-3.5 w-3.5" />,
                () => void download(() => teamApi.saveBlob(blobId, alt || blobId)), downloading)}
            {tool(t('image.copyLink'), <Link2 className="h-3.5 w-3.5" />, () => void copy(blobId ? `![${alt}](${attachmentRef(blobId)})` : src))}
            {tool(t('image.copyImage'), <ImageIcon className="h-3.5 w-3.5" />, () => {
              if (!img.current) return;
              copyImageElement(img.current).then(
                () => toast.success(t('image.imageCopied')),
                () => toast.error(t('image.copyImageFailed')),
              );
            })}
            {onDelete && tool(t('image.delete'), <Trash2 className="h-3.5 w-3.5" />, onDelete)}
          </span>
        </span>
      )}
      {open && blobId && <AttachmentPreviewLayer file={previewFile(blobId, alt)} onClose={() => setOpen(false)} />}
    </>
  );
}
