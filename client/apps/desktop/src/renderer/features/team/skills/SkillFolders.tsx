import * as Dialog from '@radix-ui/react-dialog';
import { useQuery } from '@tanstack/react-query';
import { BookOpenText, ChevronRight, Folder, FolderOpen, Plus } from 'lucide-react';
import { useId, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SelectField } from '@/components/ui/select';
import { TreeRow } from '@/components/ui/tree-row';
import { cn } from '@/lib/utils';

import { teamQueryClient } from '../query/client';
import { skillFolderOptions } from '../query/pageQueries';
import { filterSkills, skillErrorText } from './skills';

export interface SkillFolder {
  id: string;
  parent_id: string | null;
  name: string;
}

export interface SkillPlacement {
  id: string;
  name: string;
  description?: string | null;
  folder_id?: string | null;
}

const FOLDER_NAME_MAX = 128;
export const UNCATEGORIZED = '';
const EMPTY_FOLDERS: SkillFolder[] = [];

export function useSkillFolders(spaceId: string, enabled = true) {
  const query = useQuery(skillFolderOptions(spaceId, enabled), teamQueryClient);
  return { ...query, folders: query.data ?? EMPTY_FOLDERS };
}

export function skillFolderPath(folders: SkillFolder[], id: string | null | undefined): SkillFolder[] {
  const path: SkillFolder[] = [];
  while (id) {
    const folder = folders.find((item) => item.id === id);
    if (!folder) break;
    path.unshift(folder);
    id = folder.parent_id;
  }
  return path;
}

export function useSkillFolderCatalog(folders: SkillFolder[], skills: readonly SkillPlacement[]) {
  const { t, i18n } = useTranslation('teamSkills');
  return useMemo(() => {
    const byId = new Map(folders.map((folder) => [folder.id, folder]));
    const children = new Map<string | null, SkillFolder[]>();
    for (const folder of [...folders].sort((a, b) => a.name.localeCompare(b.name, i18n.language))) {
      const siblings = children.get(folder.parent_id) ?? [];
      siblings.push(folder);
      children.set(folder.parent_id, siblings);
    }
    const counts = new Map<string, number>();
    const placement = (skill: SkillPlacement) => skill.folder_id && byId.has(skill.folder_id) ? skill.folder_id : UNCATEGORIZED;
    for (const skill of skills) {
      let id: string | null = placement(skill);
      while (id !== null) {
        counts.set(id, (counts.get(id) ?? 0) + 1);
        id = byId.get(id)?.parent_id ?? null;
      }
    }
    const uncategorized = { id: UNCATEGORIZED, name: t('folders.uncategorized'), parent_id: null };
    byId.set(UNCATEGORIZED, uncategorized);
    if (counts.has(UNCATEGORIZED)) children.set(null, [...(children.get(null) ?? []), uncategorized]);
    const path = (folderId: string | null) => {
      const chain: SkillFolder[] = [];
      let folder = folderId === null ? undefined : byId.get(folderId);
      while (folder) {
        chain.unshift(folder);
        folder = folder.parent_id === null ? undefined : byId.get(folder.parent_id);
      }
      return chain;
    };
    return { byId, children, counts, placement, path };
  }, [folders, skills, i18n.language, t]);
}

export function SkillFolderBreadcrumb({ path, onSelect }: { path: SkillFolder[]; onSelect: (id: string | null) => void }) {
  const { t } = useTranslation('teamSkills');
  const parts = [{ id: null, name: t('folders.all') }, ...path];
  return (
    <nav aria-label={t('folders.heading')} className="flex min-w-0 items-center gap-1.5 text-13">
      {parts.map((part, index) => (
        <div key={part.id ?? 'all'} className="flex min-w-0 items-center gap-1.5">
          {index > 0 && <ChevronRight size={13} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />}
          {index === parts.length - 1
            ? <span aria-current="location" title={part.name} className="truncate font-medium">{part.name}</span>
            : <button type="button" title={part.name} onClick={() => onSelect(part.id)}
                className="truncate rounded text-[var(--text-secondary)] hover:text-[var(--text-primary)]">{part.name}</button>}
        </div>
      ))}
    </nav>
  );
}

export function SkillFolderSidebar({ catalog, total, current, onSelect, onCreate, renderActions }: {
  catalog: ReturnType<typeof useSkillFolderCatalog>;
  total: number;
  current: string | null;
  onSelect: (id: string | null) => void;
  onCreate?: () => void;
  renderActions: (folder: SkillFolder) => ReactNode;
}) {
  const { t } = useTranslation('teamSkills');
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [showOnNarrow, setShowOnNarrow] = useState(false);
  const panelId = useId();
  const select = (id: string | null) => {
    onSelect(id);
    setShowOnNarrow(false);
  };
  const toggle = (id: string) => setExpanded((previous) => {
    const next = new Set(previous);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  const count = (value: number) => (
    <span aria-hidden className="shrink-0 text-11 tabular-nums text-[var(--text-secondary)]">{value}</span>
  );
  const branch = (parentId: string | null, depth: number): ReactNode =>
    (catalog.children.get(parentId) ?? []).map((folder) => {
      const hasChildren = !!catalog.children.get(folder.id)?.length;
      const open = expanded.has(folder.id);
      return (
        <div key={folder.id}>
          <TreeRow label={folder.name} icon={open ? FolderOpen : Folder} depth={Math.min(depth, 8)} selected={current === folder.id}
            expanded={hasChildren ? open : undefined} expandLabel={t(open ? 'folders.collapse' : 'folders.expand', { name: folder.name })}
            onActivate={() => select(folder.id)} onExpand={hasChildren ? () => toggle(folder.id) : undefined}
            trailing={count(catalog.counts.get(folder.id) ?? 0)} actions={folder.id ? renderActions(folder) : undefined} />
          {open && branch(folder.id, depth + 1)}
        </div>
      );
    });
  return (
    <aside className="min-w-0 shrink-0 border-b border-[var(--border-default)] pb-2 lg:w-52 lg:border-b-0 lg:border-e lg:pb-0 lg:pe-3">
      <div className="mb-1 flex min-w-0 items-center justify-between gap-2 px-1">
        <span className="hidden text-12 text-[var(--text-secondary)] lg:block">{t('folders.heading')}</span>
        <Button type="button" variant="secondary" tone="quiet" size="xs" aria-controls={panelId}
          aria-expanded={showOnNarrow} onClick={() => setShowOnNarrow(!showOnNarrow)} className="lg:hidden">
          <Folder size={13} />{t('folders.heading')}
        </Button>
        {onCreate && <Button type="button" variant="secondary" tone="quiet" size="xs" compact
          aria-label={t('folders.create')} title={t('folders.create')} onClick={onCreate}>
          <Plus size={15} />
        </Button>}
      </div>
      <div id={panelId} className={cn('max-h-64 overflow-auto lg:block lg:max-h-[calc(100vh-156px)]', !showOnNarrow && 'hidden')}>
        <TreeRow label={t('folders.all')} icon={BookOpenText} selected={current === null} onActivate={() => select(null)} trailing={count(total)} />
        <div className="my-1 border-t border-[var(--border-default)]" />
        {branch(null, 0)}
      </div>
    </aside>
  );
}

export function FolderPath({ path, description }: { path: string; description?: string }) {
  const text = description ? `${path} · ${description}` : path;
  return <span className="block truncate text-12 text-[var(--text-secondary)]" title={text}>{text}</span>;
}

export function SkillChoiceList<T extends SkillPlacement>({ skills, folders, renderSkill, maxHeight, searchLabel, noMatch, selected }: {
  skills: T[];
  folders: SkillFolder[];
  renderSkill: (skill: T, path: string | undefined) => ReactNode;
  maxHeight: string;
  searchLabel: string;
  noMatch: string;
  selected: (id: string) => boolean;
}) {
  const { t } = useTranslation('teamSkills');
  const [query, setQuery] = useState('');
  const [folderId, setFolderId] = useState<string | null>(null);
  const [review, setReview] = useState(false);
  const catalog = useSkillFolderCatalog(folders, skills);
  const browsing = folders.length > 0;
  const current = folderId !== null && catalog.counts.has(folderId) ? folderId : null;
  const searching = !!query.trim();
  const flat = searching || review || !browsing;
  const picked = skills.filter((skill) => selected(skill.id));
  const shown = flat ? filterSkills(review ? picked : skills, query)
    : skills.filter((skill) => catalog.placement(skill) === current);
  const directories = flat ? [] : (catalog.children.get(current) ?? []).filter((folder) => catalog.counts.has(folder.id));
  return (
    <>
      <div className="flex min-w-0 items-center gap-2">
        <div className="min-w-0 flex-1">
          <Input size="sm" value={query} onChange={setQuery} placeholder={searchLabel} ariaLabel={searchLabel} />
        </div>
        {(picked.length > 0 || review) && <Button type="button" size="xs" variant="secondary" tone="quiet"
          aria-pressed={review} onClick={() => { setReview(!review); setQuery(''); }}>{t('folders.review')}</Button>}
      </div>
      {!flat && <div className="mt-2 px-1"><SkillFolderBreadcrumb path={catalog.path(current)} onSelect={setFolderId} /></div>}
      <ul className={cn('mt-2 overflow-auto rounded-lg border border-[var(--border-default)]', maxHeight)}>
        {directories.map((folder) => (
          <li key={folder.id} className="border-b border-[var(--border-default)] px-2 py-1">
            <TreeRow label={folder.name} icon={Folder} onActivate={() => setFolderId(folder.id)}
              trailing={<ChevronRight size={13} className="shrink-0 text-[var(--text-secondary)]" aria-hidden />} />
          </li>
        ))}
        {shown.map((skill) => (
          <li key={skill.id}>{renderSkill(skill, searching || review
            ? catalog.path(catalog.placement(skill)).map((folder) => folder.name).join(' / ')
            : undefined)}</li>
        ))}
        {!shown.length && !directories.length &&
          <li className="px-3 py-4 text-center text-13 text-[var(--text-secondary)]">{noMatch}</li>}
      </ul>
    </>
  );
}

export function SkillFolderSelect({ folders, value, onChange, label, rootLabel, excludedId, disabled }: {
  folders: SkillFolder[];
  value: string | null;
  onChange: (value: string | null) => void;
  label: string;
  rootLabel: string;
  excludedId?: string;
  disabled?: boolean;
}) {
  const inputId = useId();
  const options = folders.flatMap((folder) => {
    const path = skillFolderPath(folders, folder.id);
    if (excludedId && path.some((part) => part.id === excludedId)) return [];
    return [{ value: folder.id, label: path.map((part) => part.name).join(' / ') }];
  }).sort((a, b) => a.label.localeCompare(b.label));
  return (
    <div className="flex min-w-0 flex-col gap-1.5 text-13">
      <label htmlFor={inputId}>{label}</label>
      <SelectField id={inputId} ariaLabel={label} value={value ?? ''} onValueChange={(id) => onChange(id || null)}
        disabled={disabled} options={[{ value: '', label: rootLabel }, ...options]} />
    </div>
  );
}

export type FolderAction =
  | { type: 'folder'; folder?: SkillFolder; parentId?: string }
  | { type: 'skills'; ids: string[]; folderId: string | null };

export function SkillFolderDialog({ action, folders, onClose, onSave }: {
  action: FolderAction;
  folders: SkillFolder[];
  onClose: () => void;
  onSave: (folderId: string | null, name: string) => Promise<void>;
}) {
  const { t } = useTranslation('teamSkills');
  const folder = action.type === 'folder' ? action.folder : undefined;
  const [name, setName] = useState(folder?.name ?? '');
  const [folderId, setFolderId] = useState(action.type === 'skills' ? action.folderId : folder?.parent_id ?? action.parentId ?? null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const editing = action.type === 'folder';
  const nameLength = Array.from(name.trim()).length;
  const invalidName = nameLength > FOLDER_NAME_MAX || name.trim() === '.' || name.trim() === '..'
    || Array.from(name.trim()).some((char) => char === '/' || char === '\\' || char.charCodeAt(0) < 32);
  const nameError = invalidName ? t('errors.team_skill_folder_invalid') : '';
  const title = t(editing ? (folder ? 'folders.edit' : 'folders.create') : 'folders.move');
  const submit = async () => {
    if (saving || (editing && (!nameLength || invalidName))) return;
    setSaving(true);
    setError('');
    try {
      await onSave(folderId, name.trim());
      onClose();
    } catch (cause) {
      setError(skillErrorText(t, cause));
    } finally {
      setSaving(false);
    }
  };
  return (
    <Dialog.Root open onOpenChange={(open) => !open && !saving && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content className="modal-panel fixed inset-0 z-[10000] m-auto h-fit w-[440px] max-w-[calc(100vw-32px)] p-5"
          style={WINDOW_NO_DRAG_STYLE} aria-describedby={undefined}>
          <Dialog.Title className="text-lg font-medium">{title}</Dialog.Title>
          <form className="mt-4 flex flex-col gap-3" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
            {editing && <label className="flex flex-col gap-1.5 text-13">
              {t('folders.name')}
              <Input value={name} onChange={setName} autoFocus disabled={saving} aria-invalid={invalidName} />
              <span className={cn('self-end text-xs tabular-nums', invalidName ? 'text-[var(--error-fg)]' : 'text-[var(--text-secondary)]')}>
                {nameLength} / {FOLDER_NAME_MAX}
              </span>
            </label>}
            <SkillFolderSelect folders={folders} value={folderId} onChange={setFolderId} excludedId={folder?.id} disabled={saving}
              label={t(editing ? 'folders.parent' : 'folders.destination')} rootLabel={t(editing ? 'folders.root' : 'folders.uncategorized')} />
            {(nameError || error) && <p role="alert" className="text-13 text-[var(--error-fg)]">{nameError || error}</p>}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="secondary" disabled={saving} onClick={onClose}>{t('common.cancel')}</Button>
              <Button type="submit" variant="primary" loading={saving} disabled={saving || (editing && (!nameLength || invalidName))}>{t('folders.save')}</Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
