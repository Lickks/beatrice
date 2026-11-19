/**
 * 任务侧栏「产物」区（照 Multica DeliverablesSection）：这个任务的评论里交付的文件（描述附件是输入，不算），
 * 同名同类型的重复上传算同一文件的新版本，只列最新版并标版本号。运行分支在运行详情里看，MR 在合并请求区，都不在这里。
 * 没有文件时不显示。点文件是应用内预览（AttachmentPreview），右上角可以改用系统程序打开。
 * 数据在 `issueDetailKeys.deliverables` 缓存里，本任务的评论事件和 `reset` 由实时层失效重取。
 */
import { File, FileArchive, FileAudio, FileCode, FileSpreadsheet, FileText, FileVideo, ImageIcon, type LucideIcon } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Copy } from 'lucide-react';
import { toast } from '@/lib/toast';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

import { teamQueryClient } from '../../query/client';
import { issueDeliverablesOptions } from '../../query/issueDetail';
import { AttachmentPreviewLayer } from '../attachments';
import { useImageThumb } from '../attachmentMedia';
import { isThumbnailable, previewKind, structuredKind } from '../previewKind';
import type { TeamAttachment } from '../types';
import { SidebarSectionHeader } from './SidebarSectionHeader';

export interface DeliverableFile {
  key: string;
  latest: TeamAttachment;
  versions: TeamAttachment[];
}

export interface Deliverables {
  files: DeliverableFile[];
}

const EMPTY: Deliverables = { files: [] };

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const ARCHIVE_EXT = /\.(zip|tar|gz|tgz|bz2|xz|7z|rar)$/i;

/** 文件按类型的图标（照 Multica fileIcon） */
function fileIcon(a: TeamAttachment): LucideIcon {
  if (ARCHIVE_EXT.test(a.filename)) return FileArchive;
  const structured = structuredKind(a.filename, a.content_type);
  if (structured === 'csv' || structured === 'tsv') return FileSpreadsheet;
  switch (previewKind(a.filename, a.content_type)) {
    case 'image':
      return ImageIcon;
    case 'video':
      return FileVideo;
    case 'audio':
      return FileAudio;
    case 'pdf':
    case 'markdown':
      return FileText;
    case 'html':
    case 'text':
      return FileCode;
    default:
      return File;
  }
}

/** 图片产物的缩略图（3 列网格里的一格）；进视口才读，读不到 / 太大时退回文件行 */
function ImageCell({ file, onOpen }: { file: DeliverableFile; onOpen: () => void }) {
  const a = file.latest;
  const { ref, thumb } = useImageThumb(a.blob_id, a.content_type);
  return (
    <button
      ref={ref}
      type="button"
      title={a.filename}
      aria-label={a.filename}
      data-thumb={thumb.state}
      onClick={onOpen}
      className={cn(
        'aspect-[4/3] overflow-hidden rounded-md border border-[var(--border-default)] bg-[var(--surface-chip)] bg-cover bg-center bg-no-repeat hover:opacity-90',
        thumb.state !== 'ready' && 'animate-pulse',
      )}
      style={{ backgroundImage: thumb.state === 'ready' ? `url("${thumb.url}")` : undefined }}
    />
  );
}

function FileRow({ file, onOpen }: { file: DeliverableFile; onOpen: () => void }) {
  const { t } = useTranslation('teamIssues');
  const Icon = fileIcon(file.latest);
  return (
    <button
      type="button"
      title={file.latest.filename}
      className="-mx-2 flex w-[calc(100%+1rem)] items-center gap-2 rounded-md px-2 py-1 text-left text-xs hover:bg-[var(--surface-hover)]"
      onClick={onOpen}
    >
      <Icon className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" />
      <span className="min-w-0 truncate">{file.latest.filename}</span>
      {file.versions.length > 1 && (
        <span className="shrink-0 rounded bg-[var(--surface-chip)] px-1 text-[11px] tabular-nums text-[var(--text-secondary)]">
          {t('deliverables.version', { n: file.versions.length })}
        </span>
      )}
      <span className="ml-auto shrink-0 pl-2 text-[11px] tabular-nums text-[var(--text-tertiary)]">{size(file.latest.size_bytes)}</span>
    </button>
  );
}

export function DeliverablesSection({ issueId, spaceId, requested }: { issueId: string; spaceId?: string; requested?: string | null }) {
  const { t } = useTranslation('teamIssues');
  const { data = EMPTY } = useQuery(issueDeliverablesOptions(issueId), teamQueryClient);
  const [preview, setPreview] = useState<TeamAttachment | null>(null);
  const [open, setOpen] = useState(true);

  const { files } = data;
  useEffect(() => {
    if (!requested) return;
    let cancelled = false;
    void teamQueryClient.fetchQuery({ ...issueDeliverablesOptions(issueId), staleTime: 0 }).then((latest) => {
      if (cancelled) return;
      const match = latest.files.find((file) => file.latest.filename.trim() === requested);
      if (match) setPreview(match.latest);
      else toast.error(t('deliverables.linkMissing'));
    }, () => {
      if (!cancelled) toast.error(t('deliverables.linkLoadFailed'));
    });
    return () => { cancelled = true; };
  }, [issueId, requested, t]);
  const copyButton = (file: DeliverableFile) => spaceId && (
    <button type="button" className="shrink-0 rounded p-1 hover:bg-[var(--surface-hover)]"
      aria-label={t('deliverables.copyLatestLink')} title={t('deliverables.copyLatestLink')}
      onClick={() => void navigator.clipboard.writeText(
        `beatrice://team/${encodeURIComponent(spaceId)}/issues/${encodeURIComponent(issueId)}?deliverable=${encodeURIComponent(file.latest.filename.trim())}`
      ).then(() => toast.success(t('deliverables.linkCopied')), () => toast.error(t('deliverables.copyFailed')))}>
      <Copy size={13} />
    </button>
  );
  if (!files.length) return null;
  const images = files.filter((f) => isThumbnailable(f.latest));
  const others = files.filter((f) => !isThumbnailable(f.latest));
  return (
    <section aria-label={t('deliverables.title')}>
      <SidebarSectionHeader title={t('deliverables.title')} count={files.length} open={open} onToggle={() => setOpen((v) => !v)} />
      {open && (
        <div className="pl-2">
          {images.length > 0 && (
            <div className="mb-1.5 grid grid-cols-3 gap-1.5">
              {images.map((f) => (
                <div key={f.key} className="min-w-0">
                  <ImageCell file={f} onOpen={() => setPreview(f.latest)} />
                  {copyButton(f)}
                </div>
              ))}
            </div>
          )}
          {others.map((f) => (
            <div key={f.key} className="flex items-center gap-2">
              <div className="min-w-0 flex-1"><FileRow file={f} onOpen={() => setPreview(f.latest)} /></div>
              {copyButton(f)}
            </div>
          ))}
        </div>
      )}
      {preview && <AttachmentPreviewLayer file={preview} onClose={() => setPreview(null)} />}
    </section>
  );
}
