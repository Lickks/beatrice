/**
 * 附件应用内预览（照 Multica attachment-preview-modal + utils/preview）：点附件卡片 / 交付物打开。
 *
 * - 图片：Solo 同一个看图层（ImageLightbox，可缩放）
 * - PDF：pdf.js（Solo 文件预览的 PdfPreview）。Multica 用 Chromium 自带的 PDF 查看器（iframe 指向文件地址），
 *   主窗口 CSP 的 frame-src / object-src 不放行 blob:，这里不开这个口子（ADR-0025）
 * - HTML：隔离页（preview HtmlFrame），右上角切「源码」
 * - Markdown：按团队空间的 Markdown 渲染；其余文本 / 代码：等宽原文
 * - 视频、音频：自带播放控件
 * - 其他类型、太大、读不到：一句说明 +「用系统程序打开」（原来的点开行为，右上角始终有这个按钮）
 */
import { ExternalLink, FileText, Loader2 } from 'lucide-react';
import { lazy, Suspense, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { ImageLightbox } from '@/components/chat/ImageLightbox';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { decodeTeamError, teamApi } from '../api';
import { TeamMarkdown } from './mentions';
import { HtmlFrame, PreviewDialog } from './preview';

// pdf.js 只在打开 PDF 时才加载（模块顶层就要 DOMMatrix，也不该拖进每个用到附件卡片的页面）
const PdfPreview = lazy(() => import('@/features/cc-agent/workdir-browse/PdfPreview').then((m) => ({ default: m.PdfPreview })));

export interface PreviewFile {
  blob_id: string;
  filename: string;
  content_type: string;
  size_bytes: number;
}

export type PreviewKind = 'image' | 'pdf' | 'html' | 'markdown' | 'text' | 'video' | 'audio';

/** 读字节的上限和 main 的 TEAM_PREVIEW_MAX_BYTES 一致；文本另限 2 MB（再长渲染不动，也没人在弹窗里读） */
export const PREVIEW_MAX_BYTES = 30 * 1024 * 1024;
export const TEXT_PREVIEW_MAX_BYTES = 2 * 1024 * 1024;

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'avif', 'ico']);
const VIDEO_EXT = new Set(['mp4', 'webm', 'mov', 'm4v', 'ogv']);
const AUDIO_EXT = new Set(['mp3', 'wav', 'ogg', 'm4a', 'aac', 'flac', 'opus']);
// 照 Multica utils/preview TEXT_EXTENSIONS（md / html 单独成类）
const TEXT_EXT = new Set([
  'txt', 'log', 'csv', 'tsv', 'json', 'jsonl', 'ndjson', 'xml', 'yml', 'yaml', 'toml', 'ini', 'conf',
  'dockerfile', 'makefile', 'gitignore', 'sh', 'bash', 'zsh', 'py', 'rb', 'go', 'rs', 'ts', 'tsx', 'js', 'jsx',
  'mjs', 'cjs', 'css', 'scss', 'sass', 'less', 'sql', 'java', 'kt', 'swift', 'c', 'cc', 'cpp', 'h', 'hpp', 'cs',
  'php', 'lua', 'vim', 'env', 'diff', 'patch',
]);
const TEXT_TYPES = new Set([
  'application/json', 'application/x-ndjson', 'application/javascript', 'application/xml', 'application/x-yaml',
  'application/yaml', 'application/toml', 'application/x-sh',
]);

export function previewKind(filename: string, contentType: string): PreviewKind | null {
  const base = filename.toLowerCase().split('/').pop() ?? '';
  const ext = base.includes('.') ? base.slice(base.lastIndexOf('.') + 1) : base;
  const type = (contentType || '').toLowerCase().split(';')[0].trim();
  if (IMAGE_EXT.has(ext) || type.startsWith('image/')) return 'image';
  if (ext === 'pdf' || type === 'application/pdf') return 'pdf';
  if (ext === 'html' || ext === 'htm' || type === 'text/html') return 'html';
  if (ext === 'md' || ext === 'markdown' || type === 'text/markdown') return 'markdown';
  if (VIDEO_EXT.has(ext) || type.startsWith('video/')) return 'video';
  if (AUDIO_EXT.has(ext) || type.startsWith('audio/')) return 'audio';
  if (TEXT_EXT.has(ext) || type.startsWith('text/') || TEXT_TYPES.has(type)) return 'text';
  return null;
}

const TEXT_KINDS = new Set<PreviewKind>(['html', 'markdown', 'text']);
const BUTTON = 'flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]';

type Loaded = { state: 'loading' } | { state: 'ready'; bytes: Uint8Array } | { state: 'error'; reason: 'tooLarge' | 'failed' };

export function AttachmentPreview({ file, onClose }: { file: PreviewFile; onClose: () => void }) {
  const { t } = useTranslation('teamIssues');
  const kind = previewKind(file.filename, file.content_type);
  const limit = kind && TEXT_KINDS.has(kind) ? TEXT_PREVIEW_MAX_BYTES : PREVIEW_MAX_BYTES;
  const tooLarge = file.size_bytes > limit;
  // PDF 由 PdfPreview 自己读字节
  const fetchHere = kind !== null && kind !== 'pdf' && !tooLarge;
  const [loaded, setLoaded] = useState<Loaded>({ state: 'loading' });
  const [source, setSource] = useState(false);

  useEffect(() => {
    if (!fetchHere) return;
    let gone = false;
    setLoaded({ state: 'loading' });
    teamApi.readBlob(file.blob_id).then(
      (bytes) => !gone && setLoaded({ state: 'ready', bytes }),
      (e) => !gone && setLoaded({ state: 'error', reason: decodeTeamError(e).status === 413 ? 'tooLarge' : 'failed' }),
    );
    return () => {
      gone = true;
    };
  }, [file.blob_id, fetchHere]);

  const bytes = loaded.state === 'ready' ? loaded.bytes : null;
  const text = useMemo(() => (bytes && kind && TEXT_KINDS.has(kind) ? new TextDecoder().decode(bytes) : null), [bytes, kind]);
  const mediaUrl = useMemo(
    () => (bytes && (kind === 'image' || kind === 'video' || kind === 'audio') ? URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: file.content_type || undefined })) : null),
    [bytes, kind, file.content_type],
  );
  useEffect(() => () => {
    if (mediaUrl) URL.revokeObjectURL(mediaUrl);
  }, [mediaUrl]);

  const openExternal = () =>
    void teamApi.openBlob(file.blob_id, file.filename).catch((e) => toast.error(decodeTeamError(e).message));
  const external = (
    <button type="button" className={BUTTON} onClick={openExternal}>
      <ExternalLink className="h-3.5 w-3.5" />
      {t('attachment.openExternal')}
    </button>
  );

  if (kind === 'image' && mediaUrl) return <ImageLightbox src={mediaUrl} onClose={onClose} />;

  const notice = (message: string) => (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-8 text-center" data-preview-fallback>
      <FileText className="h-8 w-8 text-[var(--text-tertiary)]" />
      <p className="text-sm text-[var(--text-secondary)]">{message}</p>
      {external}
    </div>
  );

  let body: ReactNode;
  if (!kind) body = notice(t('attachment.previewUnsupported'));
  else if (tooLarge || (loaded.state === 'error' && loaded.reason === 'tooLarge')) body = notice(t('attachment.previewTooLarge'));
  else if (loaded.state === 'error') body = notice(t('attachment.previewFailed'));
  else if (kind === 'pdf')
    body = (
      <Suspense fallback={null}>
        <PdfPreview
          workdir=""
          relPath={file.blob_id}
          size={file.size_bytes}
          mtimeMs={0}
          readBytes={() => teamApi.readBlob(file.blob_id)}
          fallback={notice(t('attachment.previewFailed'))}
        />
      </Suspense>
    );
  else if (!bytes)
    body = (
      <div className="flex h-full items-center justify-center gap-2 text-sm text-[var(--text-secondary)]">
        <Loader2 className="h-4 w-4 animate-spin" />
        {t('attachment.previewLoading')}
      </div>
    );
  else if (kind === 'html' && !source) body = <HtmlFrame html={text ?? ''} title={file.filename} />;
  else if (kind === 'markdown')
    body = (
      <div className="mx-auto max-w-3xl px-10 py-8">
        <TeamMarkdown content={text ?? ''} />
      </div>
    );
  else if (kind === 'video') body = <video src={mediaUrl ?? undefined} controls className="h-full w-full bg-black object-contain" />;
  else if (kind === 'audio')
    body = (
      <div className="flex h-full items-center justify-center p-8">
        <audio src={mediaUrl ?? undefined} controls className="w-full max-w-xl" />
      </div>
    );
  else
    body = (
      <pre className="min-h-full whitespace-pre-wrap break-words px-5 py-4 font-mono text-[length:var(--app-code-font-size)] leading-[1.5]" data-preview-text>
        {text}
      </pre>
    );

  return (
    <PreviewDialog
      title={file.filename}
      onClose={onClose}
      actions={
        <>
          {kind === 'html' && bytes && (
            <button type="button" className={cn(BUTTON, source && 'bg-[var(--surface-hover)] text-[var(--text-primary)]')} aria-pressed={source} onClick={() => setSource((v) => !v)}>
              {t('htmlBlock.source')}
            </button>
          )}
          {external}
        </>
      }
    >
      {body}
    </PreviewDialog>
  );
}
