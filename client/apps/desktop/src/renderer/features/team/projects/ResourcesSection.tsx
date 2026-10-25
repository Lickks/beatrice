/**
 * 项目详情右栏的资源区：列出资源（类型、单行地址 / 目录、模式徽标），添加、编辑、移除（移除先确认，和删除项目同款确认框）。
 */
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';

import { teamApi } from '../api';
import { MiddleTruncate } from './controls';
import type { ResourceInput, TeamProjectResource } from './model';
import { ModeBadge, ResourceDialog, resourceSummary } from './ResourceDialog';

export function ResourcesSection({
  spaceId,
  projectId,
  resources,
  onChanged,
  onError,
}: {
  spaceId: string;
  projectId: string;
  resources: TeamProjectResource[];
  onChanged: () => void;
  onError: (message: string) => void;
}) {
  const { t } = useTranslation('teamProjects');
  const confirm = useOptionalConfirmDialog();
  const [editing, setEditing] = useState<TeamProjectResource | null>(null);
  const [adding, setAdding] = useState(false);

  const save = async (input: ResourceInput) => {
    if (editing) await teamApi.patch(`/team/v1/project-resources/${editing.id}`, { ref: input.ref, label: input.label ?? '' });
    else await teamApi.post(`/team/v1/projects/${projectId}/resources`, input);
    onChanged();
  };

  const remove = async (res: TeamProjectResource, name: string) => {
    const ok = confirm
      ? await confirm.confirm({
          title: t('resource.removeTitle', { name }),
          description: t('resource.removeHint'),
          confirmText: t('action.remove'),
          confirmVariant: 'destructive',
        })
      : true;
    if (!ok) return;
    await teamApi
      .del(`/team/v1/project-resources/${res.id}`)
      .then(onChanged)
      .catch((e: Error) => onError(e.message));
  };

  return (
    <section>
      <div className="mb-2 flex items-center justify-between">
        <h3 className="text-xs font-medium text-[var(--text-secondary)]">{t('resource.title')}</h3>
        <Button variant="secondary" size="xs" compact onClick={() => setAdding(true)}>
          <Plus size={12} /> {t('resource.add')}
        </Button>
      </div>
      {resources.length === 0 && <p className="text-xs text-[var(--text-secondary)]">{t('resource.none')}</p>}
      <ul className="space-y-2">
        {resources.map((res) => {
          const { kind, detail } = resourceSummary(res, t);
          const named = res.label && res.label !== detail;
          return (
            <li key={res.id} className="rounded-lg border border-[var(--border-default)] px-2.5 py-2" data-testid="project-resource">
              <div className="flex items-center gap-1.5">
                <span className="truncate text-sm">{named ? res.label : kind}</span>
                {named && <span className="shrink-0 text-xs text-[var(--text-secondary)]">{kind}</span>}
                <span className="flex-1" />
                <ModeBadge input={res} />
                <button
                  type="button"
                  aria-label={t('resource.edit')}
                  title={t('resource.edit')}
                  className="rounded p-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
                  onClick={() => setEditing(res)}
                >
                  <Pencil size={12} />
                </button>
                <button
                  type="button"
                  aria-label={t('resource.remove')}
                  title={t('resource.remove')}
                  className="rounded p-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
                  onClick={() => void remove(res, res.label || detail)}
                >
                  <Trash2 size={12} />
                </button>
              </div>
              <MiddleTruncate text={detail} className="mt-0.5 font-mono text-xs text-[var(--text-secondary)]" />
            </li>
          );
        })}
      </ul>
      <ResourceDialog open={adding} onOpenChange={setAdding} spaceId={spaceId} onSubmit={save} />
      <ResourceDialog
        open={editing !== null}
        onOpenChange={(open) => !open && setEditing(null)}
        spaceId={spaceId}
        initial={editing ?? undefined}
        onSubmit={save}
      />
    </section>
  );
}
