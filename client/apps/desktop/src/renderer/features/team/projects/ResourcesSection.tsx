/**
 * 项目详情右栏的资源区：列出资源（类型、地址 / 目录、模式徽标），添加、编辑、删除。
 */
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';

import { teamApi } from '../api';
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
  const [editing, setEditing] = useState<TeamProjectResource | null>(null);
  const [adding, setAdding] = useState(false);

  const save = async (input: ResourceInput) => {
    if (editing) await teamApi.patch(`/team/v1/project-resources/${editing.id}`, { ref: input.ref, label: input.label ?? '' });
    else await teamApi.post(`/team/v1/projects/${projectId}/resources`, input);
    onChanged();
  };

  return (
    <section className="border-b border-[var(--border-default)] p-4">
      <div className="mb-2 flex items-center justify-between">
        <h3 className="text-xs font-medium text-muted-foreground">{t('resource.title')}</h3>
        <Button variant="secondary" size="xs" compact onClick={() => setAdding(true)}>
          <Plus size={12} /> {t('resource.add')}
        </Button>
      </div>
      {resources.length === 0 && <p className="text-xs text-muted-foreground">{t('resource.none')}</p>}
      <ul className="space-y-2">
        {resources.map((res) => {
          const { kind, detail } = resourceSummary(res, t);
          return (
            <li key={res.id} className="group rounded-md border border-[var(--border-default)] p-2" data-testid="project-resource">
              <div className="flex items-center gap-1">
                <span className="text-xs text-muted-foreground">{kind}</span>
                <span className="flex-1" />
                <button
                  type="button"
                  aria-label={t('resource.edit')}
                  className="rounded p-0.5 text-muted-foreground hover:bg-[var(--surface-hover)]"
                  onClick={() => setEditing(res)}
                >
                  <Pencil size={12} />
                </button>
                <button
                  type="button"
                  aria-label={t('resource.remove')}
                  className="rounded p-0.5 text-muted-foreground hover:bg-[var(--surface-hover)]"
                  onClick={() =>
                    void teamApi
                      .del(`/team/v1/project-resources/${res.id}`)
                      .then(onChanged)
                      .catch((e: Error) => onError(e.message))
                  }
                >
                  <Trash2 size={12} />
                </button>
              </div>
              <div className="break-all text-sm" title={detail}>
                {res.label && res.label !== detail ? `${res.label} · ${detail}` : detail}
              </div>
              <ModeBadge input={res} />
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
