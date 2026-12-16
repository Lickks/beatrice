import * as Dialog from '@radix-ui/react-dialog';
import { useQuery } from '@tanstack/react-query';
import { ChevronDown, ChevronRight, Folder } from 'lucide-react';
import { useId, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SelectField } from '@/components/ui/select';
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
const UNCATEGORIZED = '';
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

export type SkillTreeRow<T> =
  | { kind: 'folder'; folder: SkillFolder; depth: number; count: number; open: boolean }
  | { kind: 'skill'; skill: T; depth: number };

export function useSkillTree<T extends SkillPlacement>(
  folders: SkillFolder[], skills: T[], { flat = false, showEmpty = false }: { flat?: boolean; showEmpty?: boolean } = {},
) {
  const { t, i18n } = useTranslation('teamSkills');
  // Regular folders start closed; unclassified items are visible on upgrade.
  const [toggled, setToggled] = useState<Set<string>>(() => new Set());
  const toggle = (id: string) => setToggled((previous) => {
    const next = new Set(previous);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  const rows = useMemo<SkillTreeRow<T>[]>(() => {
    if (flat) return skills.map((skill) => ({ kind: 'skill', skill, depth: 0 }));
    const ids = new Set(folders.map((folder) => folder.id));
    const children = new Map<string | null, SkillFolder[]>();
    const items = new Map<string, T[]>();
    for (const folder of [...folders].sort((a, b) => a.name.localeCompare(b.name, i18n.language))) {
      const siblings = children.get(folder.parent_id) ?? [];
      siblings.push(folder);
      children.set(folder.parent_id, siblings);
    }
    for (const skill of skills) {
      const key = skill.folder_id && ids.has(skill.folder_id) ? skill.folder_id : UNCATEGORIZED;
      const group = items.get(key) ?? [];
      group.push(skill);
      items.set(key, group);
    }
    const counts = new Map<string, number>();
    const count = (folder: SkillFolder): number => {
      const total = (items.get(folder.id)?.length ?? 0) +
        (children.get(folder.id) ?? []).reduce((sum, child) => sum + count(child), 0);
      counts.set(folder.id, total);
      return total;
    };
    const roots = [...(children.get(null) ?? [])];
    if (items.has(UNCATEGORIZED)) roots.push({ id: UNCATEGORIZED, parent_id: null, name: t('folders.uncategorized') });
    roots.forEach(count);
    const result: SkillTreeRow<T>[] = [];
    const append = (folder: SkillFolder, depth: number) => {
      const total = counts.get(folder.id) ?? 0;
      if (!total && !showEmpty) return;
      const open = folder.id === UNCATEGORIZED ? !toggled.has(folder.id) : toggled.has(folder.id);
      result.push({ kind: 'folder', folder, depth, count: total, open });
      if (!open) return;
      for (const child of children.get(folder.id) ?? []) append(child, depth + 1);
      for (const skill of items.get(folder.id) ?? []) result.push({ kind: 'skill', skill, depth: depth + 1 });
    };
    roots.forEach((folder) => append(folder, 0));
    return result;
  }, [flat, folders, skills, i18n.language, t, toggled, showEmpty]);
  return { rows, toggle };
}

export function FolderToggle({ row, onToggle, className }: {
  row: Extract<SkillTreeRow<SkillPlacement>, { kind: 'folder' }>;
  onToggle: (id: string) => void;
  className?: string;
}) {
  const Chevron = row.open ? ChevronDown : ChevronRight;
  return (
    <button type="button" aria-expanded={row.open} onClick={() => onToggle(row.folder.id)}
      style={{ paddingInlineStart: 12 + Math.min(row.depth, 8) * 16 }}
      className={cn('flex min-w-0 flex-1 items-center gap-2 py-2 pr-3 text-left text-13 hover:bg-[var(--surface-hover)]', className)}>
      <Chevron size={13} className="shrink-0 text-[var(--text-secondary)]" aria-hidden />
      <Folder size={15} className="shrink-0 text-[var(--text-secondary)]" aria-hidden />
      <span className="truncate font-medium" title={row.folder.name}>{row.folder.name}</span>
      <span className="shrink-0 text-xs tabular-nums text-[var(--text-secondary)]">{row.count}</span>
    </button>
  );
}

export function FolderPath({ path, description }: { path: string; description?: string }) {
  const text = description ? `${path} · ${description}` : path;
  return <span className="block truncate text-12 text-[var(--text-secondary)]" title={text}>{text}</span>;
}

export function SkillChoiceList<T extends SkillPlacement>({ skills, folders, renderSkill, maxHeight, searchLabel, noMatch }: {
  skills: T[];
  folders: SkillFolder[];
  renderSkill: (skill: T, path: string | undefined) => ReactNode;
  maxHeight: string;
  searchLabel: string;
  noMatch: string;
}) {
  const { t } = useTranslation('teamSkills');
  const [query, setQuery] = useState('');
  const searching = !!query.trim();
  const shown = useMemo(() => filterSkills(skills, query), [skills, query]);
  const { rows, toggle } = useSkillTree(folders, shown, { flat: searching });
  return (
    <>
      <Input size="sm" value={query} onChange={setQuery} placeholder={searchLabel} ariaLabel={searchLabel} />
      <ul className={cn('mt-2 overflow-auto rounded-lg border border-[var(--border-default)]', maxHeight)}>
        {rows.map((row) => row.kind === 'folder' ? (
          <li key={`folder:${row.folder.id}`} className="flex border-b border-[var(--border-default)]">
            <FolderToggle row={row} onToggle={toggle} />
          </li>
        ) : (
          <li key={row.skill.id} style={{ paddingInlineStart: Math.min(row.depth, 8) * 16 }}>
            {renderSkill(row.skill, searching ? skillFolderPath(folders, row.skill.folder_id).map((folder) => folder.name).join(' / ')
              || t('folders.uncategorized') : undefined)}
          </li>
        ))}
        {!rows.length && <li className="px-3 py-4 text-center text-13 text-[var(--text-secondary)]">{noMatch}</li>}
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
