/**
 * 任务侧栏「产物」区（照 Multica DeliverablesSection）：这个任务的评论里交付的文件（描述附件是输入，不算），
 * 同名同类型的重复上传算同一文件的新版本，只列最新版并标版本号。运行分支在运行详情里看，MR 在合并请求区，都不在这里。
 * 没有文件时不显示。点文件是应用内预览（AttachmentPreview），右上角可以改用系统程序打开。
 * 数据在 `issueDetailKeys.deliverables` 缓存里，本任务的评论事件和 `reset` 由实时层失效重取。
 */
import { useContentLayoutMaxWidth } from '@/hooks/useContentLayoutMaxWidth';
import * as Dialog from '@radix-ui/react-dialog';
import { File, FileArchive, FileAudio, FileCode, FileSpreadsheet, FileText, FileVideo, ImageIcon, LayoutGrid, X, type LucideIcon } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { toast } from '@/lib/toast';
import { useTranslation } from 'react-i18next';

import { extractExt } from '@/lib/fileTypes';
import { cn } from '@/lib/utils';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';

import { TeamTip } from '../../components/TeamTip';
import { teamQueryClient } from '../../query/client';
import { issueDeliverablesOptions } from '../../query/issueDetail';
import { AttachmentPreviewLayer } from '../attachments';
import { useImageThumb } from '../attachmentMedia';
import { useIssueCatalog } from '../catalog';
import { isThumbnailable, PREVIEW_MAX_BYTES, previewKind, structuredKind } from '../previewKind';
import type { TeamAttachment } from '../types';
import { SidebarSectionHeader } from './SidebarSectionHeader';
import { VideoFirstFrame } from './VideoFirstFrame';

export interface DeliverableFile {
  key: string;
  latest: TeamAttachment;
  versions: TeamAttachment[];
  has_thumbnail: boolean;
}

export interface Deliverables {
  files: DeliverableFile[];
}

const EMPTY: Deliverables = { files: [] };
const FILTERS = ['all', 'image', 'document', 'video', 'other'] as const;
type FileFilter = typeof FILTERS[number];

function fileCategory(file: TeamAttachment): Exclude<FileFilter, 'all'> {
  const kind = previewKind(file.filename, file.content_type);
  if (kind === 'image' || kind === 'video') return kind;
  if (kind === 'pdf' || kind === 'markdown' ||
      /\.(txt|rtf|docx?|odt|pptx?|odp|xlsx?|ods)$/i.test(file.filename)) return 'document';
  return 'other';
}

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

function useDeliverableImage(file: DeliverableFile) {
  const a = file.latest;
  const canReadOriginal = isThumbnailable(a);
  const canLoad = file.has_thumbnail || canReadOriginal;
  const { ref, thumb } = useImageThumb(a.blob_id, a.content_type, canLoad, {
    thumbnail: file.has_thumbnail, fallbackToOriginal: canReadOriginal,
  });
  return { ref, thumb, canLoad };
}

/** 图片产物进视口再读小图，加载失败时仍能按文件名打开。 */
function ImageCell({ file, onOpen }: { file: DeliverableFile; onOpen: (trigger: HTMLButtonElement) => void }) {
  const a = file.latest;
  const { ref, thumb, canLoad } = useDeliverableImage(file);
  return (
    <button
      ref={ref}
      type="button"
      title={a.filename}
      aria-label={a.filename}
      data-thumb={thumb.state}
      onClick={(event) => onOpen(event.currentTarget)}
      className={cn(
        'block aspect-[4/3] w-full overflow-hidden rounded-md border border-[var(--border-default)] bg-[var(--surface-chip)] bg-cover bg-center bg-no-repeat hover:opacity-90',
        canLoad && (thumb.state === 'idle' || thumb.state === 'loading') && 'animate-pulse',
      )}
      style={{ backgroundImage: thumb.state === 'ready' ? `url("${thumb.url}")` : undefined }}
    >
      {(!canLoad || thumb.state === 'failed') && <span className="block truncate px-1 text-xs">{a.filename}</span>}
    </button>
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

function OverviewImage({ file, fallback }: { file: DeliverableFile; fallback: ReactNode }) {
  const { ref, thumb, canLoad } = useDeliverableImage(file);
  return (
    <span
      ref={ref}
      data-thumb={thumb.state}
      className={cn(
        'pointer-events-none absolute inset-0 flex items-center justify-center bg-cover bg-center bg-no-repeat',
        canLoad && (thumb.state === 'idle' || thumb.state === 'loading') && 'animate-pulse bg-[var(--surface-chip)]',
      )}
      style={{ backgroundImage: thumb.state === 'ready' ? `url("${thumb.url}")` : undefined }}
    >
      {thumb.state !== 'ready' && fallback}
    </span>
  );
}

function OverviewTile({ file, onOpen }: { file: DeliverableFile; onOpen: () => void }) {
  const { t } = useTranslation('teamIssues');
  const { filename, blob_id, content_type, size_bytes } = file.latest;
  const category = fileCategory(file.latest);
  const Icon = fileIcon(file.latest);
  const fallback = <Icon className="size-7 text-[var(--text-tertiary)]" />;
  const normalizedName = filename.trim();
  const extension = extractExt(normalizedName);
  const typeLabel = extension.length > 1 && extension.length < normalizedName.length
    ? extension.slice(1).toUpperCase()
    : '';
  return (
    <button
      type="button"
      aria-label={filename}
      title={filename}
      onClick={onOpen}
      className="block w-full min-w-0 rounded-md text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--focus-ring)]"
    >
      <span data-deliverable-face aria-hidden="true" className="relative flex aspect-[16/10] w-full items-center justify-center overflow-hidden rounded-md border border-[var(--border-default)] bg-[var(--surface-chip)] hover:border-[var(--text-tertiary)]">
        {category === 'image' ? (
          <OverviewImage key={blob_id} file={file} fallback={fallback} />
        ) : category === 'video' && size_bytes <= PREVIEW_MAX_BYTES ? (
          <VideoFirstFrame key={blob_id} blobId={blob_id} contentType={content_type} fallback={fallback} />
        ) : fallback}
      </span>
      <span className="mt-1.5 flex min-w-0 items-center gap-1 text-xs">
        <span className="min-w-0 truncate">{filename}</span>
        {category !== 'image' && file.versions.length > 1 && (
          <span className="shrink-0 rounded bg-[var(--surface-chip)] px-1 text-[11px] tabular-nums text-[var(--text-secondary)]">
            {t('deliverables.version', { n: file.versions.length })}
          </span>
        )}
      </span>
      <span className="mt-0.5 flex min-w-0 items-center gap-1 text-[11px] tabular-nums text-[var(--text-secondary)]">
        {typeLabel && <><span className="min-w-0 truncate">{typeLabel}</span><span aria-hidden="true">·</span></>}
        <span className="shrink-0">{size(size_bytes)}</span>
      </span>
    </button>
  );
}

function DeliverablesOverview({
  identifier, files, onLocate,
}: {
  identifier: string;
  files: DeliverableFile[];
  onLocate?: (commentId: string) => void;
}) {
  const maxWidth = useContentLayoutMaxWidth();
  const { t, i18n } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const [filter, setFilter] = useState<FileFilter>('all');
  const [content, setContent] = useState<HTMLDivElement | null>(null);
  const [preview, setPreview] = useState<TeamAttachment | null>(null);
  const closePreview = () => {
    const fileId = preview?.id;
    setPreview(null);
    requestAnimationFrame(() => {
      const card = Array.from(content?.querySelectorAll<HTMLElement>('[data-deliverable-id]') ?? [])
        .find((element) => element.dataset.deliverableId === fileId);
      card?.querySelector('button')?.focus({ preventScroll: true });
    });
  };
  const counts: Record<FileFilter, number> = { all: files.length, image: 0, document: 0, video: 0, other: 0 };
  const groups = new Map<string | null, DeliverableFile[]>();
  for (const file of files) {
    const category = fileCategory(file.latest);
    counts[category] += 1;
    if (filter !== 'all' && filter !== category) continue;
    const commentId = file.latest.comment_id;
    const group = groups.get(commentId);
    if (group) group.push(file);
    else groups.set(commentId, [file]);
  }

  return (
    <Dialog.Portal>
      <Dialog.Content className="modal-panel fixed inset-0 z-[10000] flex flex-col text-[var(--text-primary)]"
        style={WINDOW_NO_DRAG_STYLE} aria-describedby={undefined}
        ref={setContent} data-deliverables-overview
        onEscapeKeyDown={(event) => { if (preview) event.preventDefault(); }}>
        <header inert={Boolean(preview)} className="flex flex-wrap items-center gap-x-5 gap-y-2 border-b border-[var(--border-default)] px-4 py-3 sm:px-6">
          <div className="min-w-0 flex-1">
            <Dialog.Title className="truncate text-base font-semibold">{t('deliverables.overviewTitle', { identifier })}</Dialog.Title>
            <p className="text-xs text-[var(--text-secondary)]">{t('deliverables.summary', { count: files.length, size: size(files.reduce((bytes, file) => bytes + file.latest.size_bytes, 0)) })}</p>
          </div>
          <div className="order-last flex w-full flex-wrap gap-1 sm:order-none sm:w-auto" role="group" aria-label={t('deliverables.filterLabel')}>
            {FILTERS.map((category) => (
              <Button key={category} type="button" size="sm" variant="secondary" tone={filter === category ? 'default' : 'quiet'}
                aria-pressed={filter === category} onClick={() => setFilter(category)}>
                {t(`deliverables.filters.${category}`)} <span className="tabular-nums text-[var(--text-tertiary)]">{counts[category]}</span>
              </Button>
            ))}
          </div>
          <Dialog.Close asChild>
            <Button type="button" size="xs" variant="secondary" tone="quiet" compact aria-label={t('action.close')}><X className="size-4" /></Button>
          </Dialog.Close>
        </header>
        <div inert={Boolean(preview)} data-deliverables-scroll className="min-h-0 flex-1 overflow-y-auto px-4 py-6 sm:px-6">
          {groups.size === 0 && <p className="pt-12 text-center text-sm text-[var(--text-secondary)]">{t('deliverables.empty')}</p>}
          <div className="mx-auto w-full max-w-6xl space-y-6" style={{ maxWidth }}>
            {[...groups].reverse().map(([commentId, group]) => {
              const first = group[group.length - 1].latest;
              const author = catalog.actorName(first.uploader_type, first.uploader_id) || t('deliverables.comment');
              return (
                <section key={commentId ?? ''} className="space-y-2">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <h3 className="max-w-full truncate text-sm font-medium" title={author}>{author}</h3>
                    <time dateTime={first.created_at} className="text-xs text-[var(--text-secondary)]">
                      {first.created_at && new Date(first.created_at).toLocaleString(i18n?.language)}
                    </time>
                    {onLocate && commentId && (
                      <Button type="button" size="sm" variant="secondary" tone="quiet" className="ml-auto" onClick={() => onLocate(commentId)}>
                        {t('deliverables.locateComment')}
                      </Button>
                    )}
                  </div>
                  <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,10rem),1fr))] gap-3">
                    {[...group].reverse().map((file) => (
                      <div key={file.key} data-deliverable-id={file.latest.id} className="min-w-0">
                        <OverviewTile file={file} onOpen={() => setPreview(file.latest)} />
                      </div>
                    ))}
                  </div>
                </section>
              );
            })}
          </div>
        </div>
        {preview && content && (
          <AttachmentPreviewLayer file={preview} onClose={closePreview} portalContainer={content} refocusVideoOnPlay />
        )}
      </Dialog.Content>
    </Dialog.Portal>
  );
}

export function DeliverablesSection({ issueId, identifier, requested, onLocate }: {
  issueId: string;
  identifier?: string;
  requested?: string | null;
  onLocate?: (commentId: string) => void;
}) {
  const { t } = useTranslation('teamIssues');
  const { data = EMPTY } = useQuery(issueDeliverablesOptions(issueId), teamQueryClient);
  const [preview, setPreview] = useState<TeamAttachment | null>(null);
  const imageTrigger = useRef<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(true);
  const [overview, setOverview] = useState(false);

  const closePreview = () => {
    const trigger = imageTrigger.current;
    imageTrigger.current = null;
    setPreview(null);
    if (trigger) requestAnimationFrame(() => trigger.focus({ preventScroll: true }));
  };

  const { files } = data;
  useEffect(() => {
    if (!requested) return;
    let cancelled = false;
    void teamQueryClient.fetchQuery({ ...issueDeliverablesOptions(issueId), staleTime: 0 }).then((latest) => {
      if (cancelled) return;
      const match = latest.files.find((file) => file.latest.filename.trim() === requested);
      if (match) {
        imageTrigger.current = null;
        setPreview(match.latest);
      }
      else toast.error(t('deliverables.linkMissing'));
    }, () => {
      if (!cancelled) toast.error(t('deliverables.linkLoadFailed'));
    });
    return () => { cancelled = true; };
  }, [issueId, requested, t]);
  if (!files.length) return null;
  const images = files.filter((file) => fileCategory(file.latest) === 'image').slice(0, 3);
  const others = files.filter((file) => fileCategory(file.latest) !== 'image').slice(0, 4);
  const viewAll = t('deliverables.viewAll', { count: files.length });
  return (
    <Dialog.Root open={overview} onOpenChange={setOverview}>
      <section aria-label={t('deliverables.title')}>
        <SidebarSectionHeader title={t('deliverables.title')} count={files.length} open={open} onToggle={() => setOpen((v) => !v)}
          actions={(
            <TeamTip text={viewAll}>
              <Dialog.Trigger asChild>
                <Button type="button" size="xs" variant="secondary" tone="quiet" compact aria-label={viewAll}><LayoutGrid className="size-4" /></Button>
              </Dialog.Trigger>
            </TeamTip>
          )} />
        {open && (
          <div className="pl-2">
            {images.length > 0 && (
              <div className="mb-1.5 grid grid-cols-3 gap-1.5">
                {images.map((f) => (
                  <div key={f.key} className="min-w-0">
                    <ImageCell key={f.latest.blob_id} file={f} onOpen={(trigger) => {
                      imageTrigger.current = trigger;
                      setPreview(f.latest);
                    }} />
                  </div>
                ))}
              </div>
            )}
            {others.map((f) => (
              <FileRow key={f.key} file={f} onOpen={() => setPreview(f.latest)} />
            ))}
          </div>
        )}
        {preview && (
          <AttachmentPreviewLayer
            file={preview}
            onClose={closePreview}
            // Keep image key handling inside the portal before the attachment layer stops bubbling.
            portalContainer={fileCategory(preview) === 'image' ? document.body : undefined}
          />
        )}
      </section>
      {overview && <DeliverablesOverview identifier={identifier ?? ''} files={files}
        onLocate={onLocate && ((commentId) => { setOverview(false); onLocate(commentId); })} />}
    </Dialog.Root>
  );
}
