/**
 * 任务侧栏「交付物」区（照 Multica DeliverablesSection）：这个任务的评论里交付的文件（描述附件是输入，不算），
 * 同名同类型的重复上传算同一文件的新版本，只列最新版并标版本号；另列本任务运行推出的分支（失败 / 停止的运行不算）。
 * MR 在上面的合并请求区，不在这里重复。都没有时不显示。点文件是应用内预览（AttachmentPreview），右上角可以改用系统程序打开。
 * 收到本任务的 `comment:*`、`run:*`、或 `reset` 时重取。
 */
import { GitBranch, Paperclip } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { toast } from '@/lib/toast';

import { teamApi } from '../../api';
import { useTeamEvents } from '../../events';
import { AttachmentPreviewLayer } from '../attachments';
import type { TeamAttachment } from '../types';

export interface DeliverableFile {
  key: string;
  latest: TeamAttachment;
  versions: TeamAttachment[];
}

export interface DeliverableBranch {
  branch_name: string;
  run_id: string;
  status: string;
  employee_id: string;
  employee_name: string;
  at: string;
}

interface Deliverables {
  files: DeliverableFile[];
  branches: DeliverableBranch[];
}

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function DeliverablesSection({ issueId }: { issueId: string }) {
  const { t } = useTranslation('teamIssues');
  const [data, setData] = useState<Deliverables>({ files: [], branches: [] });
  const [preview, setPreview] = useState<TeamAttachment | null>(null);

  const load = useCallback(() => {
    teamApi
      .get<Deliverables>(`/team/v1/issues/${encodeURIComponent(issueId)}/deliverables`)
      // 失败 / 停止的运行没交付出东西，它占的分支名不算交付物
      .then((d) => setData({ files: d?.files ?? [], branches: (d?.branches ?? []).filter((b) => b.status !== 'failed' && b.status !== 'cancelled') }))
      .catch(() => setData({ files: [], branches: [] }));
  }, [issueId]);
  useEffect(load, [load]);
  useTeamEvents((e) => {
    if (e.type === 'reset') return load();
    const p = (e.payload ?? {}) as { issue_id?: string; run?: { issue_id?: string } };
    if ((e.type.startsWith('comment:') || e.type.startsWith('run:')) && (p.issue_id ?? p.run?.issue_id) === issueId) load();
  });

  const { files, branches } = data;
  if (!files.length && !branches.length) return null;
  return (
    <section className="border-t border-[var(--border-default)] px-4 py-3" aria-label={t('deliverables.title')}>
      <h2 className="mb-1 text-xs font-medium text-[var(--text-secondary)]">
        {t('deliverables.title')}
        <span className="ml-1 text-[var(--text-tertiary)]">{files.length + branches.length}</span>
      </h2>
      {files.map((f) => (
        <button
          key={f.key}
          type="button"
          title={f.latest.filename}
          className="flex w-full items-center gap-2 rounded-md px-1 py-1 text-left text-13 hover:bg-sidebar-item-hover"
          onClick={() => setPreview(f.latest)}
        >
          <Paperclip className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" />
          <span className="min-w-0 truncate">{f.latest.filename}</span>
          {f.versions.length > 1 && (
            <span className="shrink-0 rounded bg-[var(--surface-chip)] px-1 text-[11px] tabular-nums text-[var(--text-secondary)]">
              {t('deliverables.version', { n: f.versions.length })}
            </span>
          )}
          <span className="ml-auto shrink-0 pl-2 text-xs tabular-nums text-[var(--text-tertiary)]">{size(f.latest.size_bytes)}</span>
        </button>
      ))}
      {branches.map((b) => (
        <button
          key={b.branch_name}
          type="button"
          title={t('deliverables.copyBranch')}
          className="flex w-full items-center gap-2 rounded-md px-1 py-1 text-left text-13 hover:bg-sidebar-item-hover"
          onClick={() =>
            void navigator.clipboard
              ?.writeText(b.branch_name)
              .then(() => toast.success(t('deliverables.branchCopied')))
              .catch(() => {})
          }
        >
          <GitBranch className="h-3.5 w-3.5 shrink-0 text-[var(--text-tertiary)]" />
          <span className="min-w-0 truncate font-mono text-xs">{b.branch_name}</span>
          <span className="ml-auto shrink-0 pl-2 text-xs text-[var(--text-tertiary)]">{b.employee_name}</span>
        </button>
      ))}
      {preview && <AttachmentPreviewLayer file={preview} onClose={() => setPreview(null)} />}
    </section>
  );
}
