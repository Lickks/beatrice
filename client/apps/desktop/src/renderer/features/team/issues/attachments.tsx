/**
 * 附件：选本机文件 → 上传成控制面 blob（拿 blob_id 再随任务 / 评论提交）；附件卡片点开走 openBlob。
 * 任务描述和评论上的附件卡片带删除（照 Multica DeleteAttachment：上传者本人或 owner / admin），只摘掉附件、不删文件本身。
 */
import { Paperclip, X } from 'lucide-react';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';

import { decodeTeamError, teamApi } from '../api';
import { useIssueCatalog } from './catalog';
import type { TeamAttachment, TeamMember } from './types';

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
  if (!attachments.length) return null;
  return (
    <div className="mt-1.5 flex flex-wrap gap-1.5">
      {attachments.map((a) => (
        <span key={a.id} className="group/att flex max-w-[240px] items-center rounded-md border border-[var(--border-default)] text-xs" data-attachment-id={a.id}>
          <button
            type="button"
            className="flex min-w-0 items-center gap-1.5 rounded-md px-2 py-1 hover:bg-[var(--surface-hover)]"
            onClick={() => void teamApi.openBlob(a.blob_id, a.filename)}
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
    </div>
  );
}
