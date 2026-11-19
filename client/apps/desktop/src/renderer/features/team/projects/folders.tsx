import * as Dialog from '@radix-ui/react-dialog';
import { useQuery } from '@tanstack/react-query';
import { ChevronDown, ChevronRight, Folder, FolderKanban, FolderPlus, Plus } from 'lucide-react';
import { useState, type DragEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { NavLink, useNavigate } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { teamApi } from '../api';
import { useContextMenu } from '../components/contextMenu';
import { DialogHeader } from '../issues/DialogHeader';
import { OptionsPicker, PropertyButton } from '../issues/pickers';
import { NAV_ROW_ACTIVE_CLASS, NAV_ROW_CLASS } from '../NavBits';
import { teamPath } from '../nav';
import { teamQueryClient } from '../query/client';
import { projectKeys, projectListOptions } from '../query/queries';
import { useSpace } from '../spaces/useSpace';
import { CreateProjectDialog } from './CreateProjectDialog';
import { type ProjectFolder, type TeamProject, useSpaceActors } from './model';
import { PrivateProjectLock } from './ProjectAccess';
import { ProjectIcon } from './pickers';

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

type Layout = { order: string[]; closed: string[] };
const EMPTY_LAYOUT: Layout = { order: [], closed: [] };

function readLayout(key: string): Layout {
  try {
    const value = localStorage.getItem(key);
    const parsed = value ? JSON.parse(value) as Partial<Layout> : {};
    return { order: Array.isArray(parsed.order) ? parsed.order : [], closed: Array.isArray(parsed.closed) ? parsed.closed : [] };
  } catch {
    return EMPTY_LAYOUT;
  }
}

export function ProjectFoldersNav({ spaceId }: { spaceId: string }) {
  const { myId } = useSpace(spaceId);
  return <ProjectFoldersNavContent key={`${spaceId}:${myId ?? ''}`} spaceId={spaceId} userId={myId ?? ''} />;
}

function ProjectFoldersNavContent({ spaceId, userId }: { spaceId: string; userId: string }) {
  const { t } = useTranslation('teamProjects');
  const navigate = useNavigate();
  const confirmation = useOptionalConfirmDialog();
  const { actors } = useSpaceActors(spaceId);
  const { data: folders = [] } = useProjectFolders(spaceId);
  const { data: projects = [] } = useQuery(projectListOptions(spaceId), teamQueryClient);
  const key = `team.project-folders.${userId}.${spaceId}`;
  const [layout, setLayout] = useState(() => readLayout(key));
  const [rootClosed, setRootClosed] = useState(false);
  const [editing, setEditing] = useState<ProjectFolder | true | null>(null);
  const [creating, setCreating] = useState<string | null>(null);
  const [menu, setMenu] = useState<ProjectFolder | null>(null);
  const ctx = useContextMenu();
  const rank = (id: string) => layout.order.includes(id) ? layout.order.indexOf(id) : Number.MAX_SAFE_INTEGER;
  const sorted = <T extends { id: string }>(items: T[]) => [...items].sort((a, b) => rank(a.id) - rank(b.id));
  const set = (next: Layout) => {
    setLayout(next);
    try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* 本次仍可使用。 */ }
  };
  const move = async (projectId: string, folderId: string | null) => {
    try {
      await teamApi.patch(`/team/v1/projects/${projectId}`, { folder_id: folderId });
      await teamQueryClient.invalidateQueries({ queryKey: projectKeys.all(spaceId) });
    } catch (error) { toast.error(error instanceof Error ? error.message : String(error)); }
  };
  const reorder = (id: string, before: string) => {
    if (id === before) return;
    const order = sorted([...folders, ...projects]).map((row) => row.id).filter((row) => row !== id);
    order.splice(order.indexOf(before), 0, id);
    set({ ...layout, order });
  };
  const allowDrop = (e: DragEvent) => {
    if (e.dataTransfer.types.includes(PROJECT_DRAG_TYPE) || e.dataTransfer.types.includes('application/beatrice-project-folder')) e.preventDefault();
  };
  const drop = (e: DragEvent, folderId: string | null, before?: TeamProject) => {
    e.preventDefault();
    e.stopPropagation();
    const id = e.dataTransfer.getData(PROJECT_DRAG_TYPE);
    const project = projects.find((item) => item.id === id);
    if (!project) return;
    if ((project.folder_id ?? null) !== folderId) void move(id, folderId);
    if (before) reorder(id, before.id);
  };
  const row = (p: TeamProject) => (
    <NavLink key={p.id} to={teamPath(spaceId, `projects/${p.id}`)} draggable
      onDragStart={(e) => e.dataTransfer.setData(PROJECT_DRAG_TYPE, p.id)} onDragOver={allowDrop}
      onDrop={(e) => drop(e, p.folder_id ?? null, p)}
      className={({ isActive }) => cn(NAV_ROW_CLASS, 'ml-3 min-w-0', isActive && NAV_ROW_ACTIVE_CLASS)}>
      <ProjectIcon value={p.icon} />
      <span title={p.title} className="min-w-0 truncate">{p.title}</span>
      {p.visibility === 'private' && <PrivateProjectLock />}
    </NavLink>
  );
  return (
    <div className="pr-2">
      <div className="flex min-w-0 items-center gap-1 rounded px-2 py-0.5" onDragOver={allowDrop} onDrop={(e) => drop(e, null)}>
        <button type="button" aria-expanded={!rootClosed} onClick={() => setRootClosed(!rootClosed)}
          className="flex min-w-0 flex-1 items-center gap-1 rounded px-1 text-left text-sm hover:bg-[var(--surface-hover)]">
          {rootClosed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
          <span className="truncate">{t('folder.projects')}</span>
        </button>
        <Button aria-label={t('folder.new')} title={t('folder.new')} size="xs" variant="secondary" tone="quiet" compact
          onClick={() => setEditing(true)}><FolderPlus size={14} /></Button>
      </div>
      {!rootClosed && (
        <>
          {sorted(projects.filter((p) => !p.folder_id)).map(row)}
          {sorted(folders).map((folder) => {
            const closed = layout.closed.includes(folder.id);
            return (
              <div key={folder.id} className="ml-2">
                <div className="flex min-w-0 items-center gap-1 rounded px-2 py-0.5" draggable
                  onDragStart={(e) => e.dataTransfer.setData('application/beatrice-project-folder', folder.id)} onDragOver={allowDrop}
                  onDrop={(e) => {
                    const from = e.dataTransfer.getData('application/beatrice-project-folder');
                    if (from && folders.some((other) => other.id === from)) {
                      e.preventDefault();
                      e.stopPropagation();
                      reorder(from, folder.id);
                    } else drop(e, folder.id);
                  }}
                  onContextMenu={(e) => { setMenu(folder); ctx.onContextMenu(e); }}>
                  <button type="button" aria-expanded={!closed} title={folder.name}
                    onClick={() => set({ ...layout, closed: closed ? layout.closed.filter((id) => id !== folder.id) : [...layout.closed, folder.id] })}
                    className="flex min-w-0 flex-1 items-center gap-1 rounded text-left text-sm hover:bg-[var(--surface-hover)]">
                    {closed ? <ChevronRight size={13} className="shrink-0" /> : <ChevronDown size={13} className="shrink-0" />}
                    <Folder size={14} className="shrink-0" />
                    <span className="min-w-0 truncate">{folder.name}</span>
                  </button>
                  <Button aria-label={t('page.new')} title={t('page.new')} size="xs" variant="secondary" tone="quiet" compact
                    onClick={() => setCreating(folder.id)}><Plus size={13} /></Button>
                </div>
                {!closed && sorted(projects.filter((p) => p.folder_id === folder.id)).map(row)}
              </div>
            );
          })}
        </>
      )}
      {menu && ctx.menu(<>
        <DropdownMenuItem onSelect={() => setEditing(menu)}>{t('folder.rename')}</DropdownMenuItem>
        <DropdownMenuItem onSelect={() => {
          const description = t('folder.deleteHint');
          void Promise.resolve(confirmation?.confirm({ title: t('folder.delete'), description }) ?? window.confirm(description))
            .then(async (ok) => {
              if (!ok) return;
              await teamApi.del(`/team/v1/spaces/${spaceId}/project-folders/${menu.id}`);
              await teamQueryClient.invalidateQueries({ queryKey: projectKeys.all(spaceId) });
            }).catch((error: Error) => toast.error(error.message));
        }}>{t('folder.delete')}</DropdownMenuItem>
      </>)}
      {editing && <ProjectFolderDialog spaceId={spaceId} folder={editing === true ? undefined : editing} onClose={() => setEditing(null)} />}
      {creating && <CreateProjectDialog open spaceId={spaceId} actors={actors} initialFolderId={creating}
        onOpenChange={(open) => { if (!open) setCreating(null); }} onCreated={(project) => navigate(teamPath(spaceId, `projects/${project.id}`))} />}
    </div>
  );
}
