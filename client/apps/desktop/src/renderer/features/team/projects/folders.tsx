import * as Dialog from '@radix-ui/react-dialog';
import { useQuery } from '@tanstack/react-query';
import { Folder, FolderKanban } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { toast } from '@/lib/toast';

import { teamApi } from '../api';
import { DialogHeader } from '../issues/DialogHeader';
import { OptionsPicker, PropertyButton } from '../issues/pickers';
import { teamQueryClient } from '../query/client';
import { projectKeys } from '../query/queries';
import type { ProjectFolder } from './model';

export const PROJECT_DRAG_TYPE = 'application/beatrice-team-project';

export function useProjectFolders(spaceId: string) {
  return useQuery({ queryKey: projectKeys.folders(spaceId), enabled: Boolean(spaceId),
    queryFn: () => teamApi.get<ProjectFolder[]>(`/team/v1/spaces/${spaceId}/project-folders`) }, teamQueryClient);
}

export function ProjectFolderPicker({ spaceId, value, onChange }: {
  spaceId: string;
  value: string | null;
  onChange: (id: string | null) => void;
}) {
  const { t } = useTranslation('teamProjects');
  const { data: folders = [] } = useProjectFolders(spaceId);
  if (!folders.length) return null;
  const name = folders.find((folder) => folder.id === value)?.name;
  return (
    <OptionsPicker ariaLabel={t('folder.label')} options={[
      { value: '', label: t('folder.root'), icon: <FolderKanban size={14} /> },
      ...folders.map((folder) => ({ value: folder.id, label: folder.name, icon: <Folder size={14} /> })),
    ]} selected={[value ?? '']} onSelect={(id) => onChange(id || null)}
    trigger={<PropertyButton icon={<Folder size={14} />} aria-label={t('folder.label')} label={name || t('folder.root')} />} />
  );
}

export function ProjectFolderDialog({ spaceId, folder, projectId, onClose }: {
  spaceId: string;
  folder?: ProjectFolder;
  projectId?: string;
  onClose: () => void;
}) {
  const { t } = useTranslation('teamProjects');
  const [name, setName] = useState(folder?.name ?? '');
  const [busy, setBusy] = useState(false);
  const url = `/team/v1/spaces/${spaceId}/project-folders`;
  return (
    <Dialog.Root open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" />
        <Dialog.Content className="modal-panel fixed inset-0 z-[10000] m-auto h-fit w-96 max-w-[calc(100vw-2rem)]"
          aria-describedby={undefined}>
          <DialogHeader title={t(folder ? 'folder.rename' : 'folder.new')} />
          <form className="space-y-3 px-6 pb-5" onSubmit={(event) => {
            event.preventDefault();
            if (!name.trim() || busy) return;
            setBusy(true);
            const request = folder ? teamApi.patch(`${url}/${folder.id}`, { name })
              : teamApi.post(url, { name, ...(projectId ? { project_id: projectId } : {}) });
            void request.then(() => {
              void teamQueryClient.invalidateQueries({ queryKey: projectKeys.all(spaceId) });
              onClose();
            }, (error: Error) => toast.error(error.message)).finally(() => setBusy(false));
          }}>
            <input autoFocus maxLength={64} aria-label={t('folder.name')} value={name} onChange={(e) => setName(e.target.value)}
              className="w-full min-w-0 rounded border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 py-1.5" />
            <div className="flex justify-end gap-2">
              <Button variant="secondary" size="sm" disabled={busy} onClick={onClose} type="button">{t('action.cancel')}</Button>
              <Button variant="cta" size="sm" loading={busy} disabled={!name.trim()} type="submit">
                {t(folder ? 'access.save' : 'action.create')}
              </Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function ProjectFoldersMenu({ spaceId, folders }: { spaceId: string; folders: ProjectFolder[] }) {
  const { t } = useTranslation('teamProjects');
  const confirmation = useOptionalConfirmDialog();
  const [editing, setEditing] = useState<ProjectFolder | 'new' | null>(null);

  async function remove(folder: ProjectFolder) {
    const description = t('folder.deleteHint');
    try {
      const confirmed = await (confirmation?.confirm({ title: t('folder.delete'), description }) ?? window.confirm(description));
      if (!confirmed) return;
      await teamApi.del(`/team/v1/spaces/${spaceId}/project-folders/${folder.id}`);
      await teamQueryClient.invalidateQueries({ queryKey: projectKeys.all(spaceId) });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    }
  }

  if (!folders.length) return null;
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="secondary" size="md" compact>
            <Folder size={14} />
            {t('folder.label')}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="max-h-[60vh] min-w-40 max-w-72 overflow-y-auto">
          {folders.map((folder) => (
            <DropdownMenuSub key={folder.id}>
              <DropdownMenuSubTrigger title={folder.name}>
                <span className="min-w-0 truncate">{folder.name}</span>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                <DropdownMenuItem onSelect={() => setTimeout(() => setEditing(folder))}>{t('folder.rename')}</DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setTimeout(() => void remove(folder))}>{t('folder.delete')}</DropdownMenuItem>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => setTimeout(() => setEditing('new'))}>{t('folder.new')}</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {editing && <ProjectFolderDialog spaceId={spaceId} folder={editing === 'new' ? undefined : editing} onClose={() => setEditing(null)} />}
    </>
  );
}
