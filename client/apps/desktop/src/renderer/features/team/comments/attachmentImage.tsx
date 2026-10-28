/**
 * 附件引用（`attachment://<blob_id>`）的显示：正文里的附件图片，读到之前 / 读不到时显示名字，点开应用内看图层。
 * 编辑器（richNodes）和只读渲染（issues/mentions）共用，不依赖 Tiptap。
 */
import { useEffect, useState } from 'react';

import { cn } from '@/lib/utils';

import { teamApi } from '../api';
import { AttachmentPreviewLayer } from '../issues/attachments';
import type { PreviewFile } from '../issues/AttachmentPreview';

const ATTACHMENT_SRC = /^attachment:\/\/([0-9A-Za-z_-]+)$/;

export const attachmentRef = (blobId: string) => `attachment://${blobId}`;
export const attachmentIdOf = (src: string | null | undefined): string | null => ATTACHMENT_SRC.exec(src ?? '')?.[1] ?? null;

const IMAGE_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
};

// 一个 blob 一份 object URL，进程内不回收（一篇描述里的图不多，切走再回来不用重新下载）
const blobUrls = new Map<string, Promise<string>>();

export function blobImageUrl(blobId: string, name: string): Promise<string> {
  let hit = blobUrls.get(blobId);
  if (!hit) {
    const type = IMAGE_TYPES[name.split('.').pop()?.toLowerCase() ?? ''];
    hit = Promise.resolve().then(() => teamApi.readBlob(blobId)).then((bytes) => URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], type ? { type } : undefined)));
    hit.catch(() => blobUrls.delete(blobId));
    blobUrls.set(blobId, hit);
  }
  return hit;
}

/** 附件图片的可显示地址；还在读是 null，读不到是 'failed' */
export function useBlobImage(blobId: string | null, name: string): string | 'failed' | null {
  const [url, setUrl] = useState<string | 'failed' | null>(null);
  useEffect(() => {
    if (!blobId) return;
    let alive = true;
    setUrl(null);
    blobImageUrl(blobId, name).then(
      (u) => alive && setUrl(u),
      () => alive && setUrl('failed'),
    );
    return () => {
      alive = false;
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

/** 正文里的附件图片：读到之前显示名字，读不到也显示名字；点开应用内看图层 */
export function AttachmentImage({ src, alt, selected }: { src: string; alt: string; selected?: boolean }) {
  const blobId = attachmentIdOf(src);
  const loaded = useBlobImage(blobId, alt);
  const [open, setOpen] = useState(false);
  const url = blobId ? loaded : src;
  return (
    <>
      {url === 'failed' || url === null ? (
        <span className="inline-flex h-16 w-24 items-center justify-center rounded-md bg-[var(--surface-chip)] px-1 text-xs text-[var(--text-tertiary)]">{alt || '…'}</span>
      ) : (
        <img
          src={url}
          alt={alt}
          draggable={false}
          data-description-image=""
          className={cn('max-h-[480px] max-w-full cursor-zoom-in rounded-md', selected && 'ring-2 ring-[var(--accent-cta-bg)]')}
          onClick={() => blobId && setOpen(true)}
        />
      )}
      {open && blobId && <AttachmentPreviewLayer file={previewFile(blobId, alt)} onClose={() => setOpen(false)} />}
    </>
  );
}
