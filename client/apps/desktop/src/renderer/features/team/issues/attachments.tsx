/** 附件：选本机文件 → 上传成控制面 blob（拿 blob_id 再随任务 / 评论提交）；附件卡片点开走 openBlob。 */
import { Paperclip, X } from 'lucide-react';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { decodeTeamError, teamApi } from '../api';
import type { TeamAttachment } from './types';

export interface UploadedBlob {
  id: string;
  filename: string;
  size_bytes: number;
  content_type: string;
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

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** 草稿里的待提交附件：上传按钮 + 已传列表（可移除）。 */
export function AttachmentDraft({
  spaceId,
  value,
  onChange,
}: {
  spaceId: string;
  value: UploadedBlob[];
  onChange: (v: UploadedBlob[]) => void;
}) {
  const { t } = useTranslation('teamIssues');
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <input
        ref={input}
        type="file"
        multiple
        hidden
        aria-label={t('attachment.add')}
        onChange={async (e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = '';
          if (!files.length) return;
          setBusy(true);
          try {
            onChange([...value, ...(await uploadFiles(spaceId, files))]);
            setError(null);
          } catch (err) {
            setError(decodeTeamError(err).message);
          } finally {
            setBusy(false);
          }
        }}
      />
      <button
        type="button"
        disabled={busy}
        aria-label={t('attachment.add')}
        title={t('attachment.add')}
        className="flex h-7 items-center gap-1 rounded-md px-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
        onClick={() => input.current?.click()}
      >
        <Paperclip className="h-3.5 w-3.5" />
        {busy ? t('attachment.uploading') : null}
      </button>
      {value.map((b) => (
        <span key={b.id} className="inline-flex items-center gap-1 rounded-md bg-[var(--surface-chip)] px-1.5 py-0.5 text-xs">
          {b.filename}
          <button type="button" aria-label={t('action.delete')} onClick={() => onChange(value.filter((x) => x.id !== b.id))}>
            <X className="h-3 w-3" />
          </button>
        </span>
      ))}
      {error && <span className="text-xs text-[var(--error-fg)]">{error}</span>}
    </div>
  );
}

export function AttachmentCards({ attachments }: { attachments: TeamAttachment[] }) {
  if (!attachments.length) return null;
  return (
    <div className="mt-1.5 flex flex-wrap gap-1.5">
      {attachments.map((a) => (
        <button
          key={a.id}
          type="button"
          className="flex max-w-[240px] items-center gap-1.5 rounded-md border border-[var(--border-default)] px-2 py-1 text-xs hover:bg-[var(--surface-hover)]"
          onClick={() => void teamApi.openBlob(a.blob_id, a.filename)}
          title={a.filename}
        >
          <Paperclip className="h-3.5 w-3.5 shrink-0" />
          <span className="min-w-0 truncate">{a.filename}</span>
          <span className="shrink-0 text-[var(--text-tertiary)]">{formatSize(a.size_bytes)}</span>
        </button>
      ))}
    </div>
  );
}
