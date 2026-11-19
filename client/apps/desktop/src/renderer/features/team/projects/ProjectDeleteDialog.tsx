import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ConfirmDialog } from '@/components/ui/confirm-dialog';

import { decodeTeamError, teamApi } from '../api';
import { teamQueryClient } from '../query/client';
import { projectListOptions } from '../query/queries';
import type { TeamProject } from './model';

export function ProjectDeleteDialog({
  spaceId,
  projects,
  batch,
  onClose,
  onDeleted,
}: {
  spaceId: string;
  projects: TeamProject[];
  batch?: boolean;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const { t } = useTranslation('teamProjects');
  const [remaining, setRemaining] = useState(projects);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const deleting = useRef(false);

  const remove = async () => {
    if (deleting.current) return;
    // Radix requests a close from the confirm click itself. Lock synchronously.
    deleting.current = true;
    if (!navigator.onLine) {
      setError(t('action.deleteOffline'));
      queueMicrotask(() => { deleting.current = false; });
      return;
    }
    setBusy(true);
    setError('');
    const deleted = new Set<string>();
    try {
      for (const project of remaining) {
        await teamApi.del(`/team/v1/projects/${encodeURIComponent(project.id)}`);
        deleted.add(project.id);
      }
    } catch (cause) {
      const message = decodeTeamError(cause).message;
      setError(navigator.onLine ? message : t('action.deleteOffline'));
    } finally {
      if (deleted.size) {
        for (const archived of [false, true]) {
          const { queryKey } = projectListOptions(spaceId, archived);
          await teamQueryClient.cancelQueries({ queryKey, exact: true });
          teamQueryClient.setQueryData<TeamProject[]>(queryKey, (list) => list?.filter((p) => !deleted.has(p.id)));
        }
      }
      deleting.current = false;
      setBusy(false);
    }
    if (deleted.size === remaining.length) {
      onClose();
      onDeleted();
    } else {
      setRemaining(remaining.filter((p) => !deleted.has(p.id)));
    }
  };

  const completedCount = projects.length - remaining.length;
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => { if (!open && !deleting.current) onClose(); }}
      loading={busy}
      title={batch ? t('batch.deleteTitle', { count: remaining.length }) : t('action.deleteTitle', { name: projects[0]?.title })}
      description={t('action.deleteHint')}
      confirmText={t('action.delete')}
      cancelText={t('action.cancel')}
      confirmVariant="destructive"
      content={
        error ? (
          <div role="alert" className="space-y-1 break-words text-sm text-[var(--error-fg)]">
            {completedCount > 0 && <p>{t('batch.deletePartial', { count: completedCount, failed: remaining.length })}</p>}
            <p>{error}</p>
          </div>
        ) : busy ? <p role="status" className="text-sm text-[var(--text-secondary)]">{t('action.deletingProject')}</p> : undefined
      }
      onConfirm={() => void remove()}
    />
  );
}
