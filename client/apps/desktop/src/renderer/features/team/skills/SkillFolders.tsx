import * as Dialog from '@radix-ui/react-dialog';
import { useQuery } from '@tanstack/react-query';
import { Check, ChevronDown, ChevronRight, Folder, FolderOpen, Inbox, MoreHorizontal, Plus } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { useHorizontalResize } from '@/hooks/useHorizontalResize';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { selectTriggerClass } from '@/components/ui/select';
import { TreeRow } from '@/components/ui/tree-row';
import { cn } from '@/lib/utils';

import { teamQueryClient } from '../query/client';
import { skillFolderOptions } from '../query/pageQueries';
import { filterSkills, skillErrorText } from './skills';
import type { useSkillDrag } from './useSkillDrag';
import './skillLibraryLayout.css';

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
const EMPTY_SKILLS: SkillPlacement[] = [];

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
        chain.push(folder);
        folder = folder.parent_id === null ? undefined : byId.get(folder.parent_id);
      }
      return chain.reverse();
    };
    return { byId, children, counts, placement, path };
  }, [folders, skills, i18n.language, t]);
}

export function SkillFolderBreadcrumb({ path, onSelect }: { path: SkillFolder[]; onSelect: (id: string | null) => void }) {
  const { t } = useTranslation('teamSkills');
  const parts = [{ id: null, name: t('folders.all') }, ...path];
  const fullPath = parts.map((part) => part.name).join(' / ');
  const hidden = parts.length > 4 ? parts.slice(1, -2) : [];
  const shown = hidden.length ? [parts[0], ...parts.slice(-2)] : parts;
  return (
    <nav aria-label={t('folders.heading')} className="flex min-w-0 items-center gap-1.5 text-13">
      {shown.map((part, index) => (
        <div key={part.id ?? 'all'} className={cn('flex min-w-0 items-center gap-1.5',
          index === shown.length - 1 ? 'flex-1' : index === 0 ? 'max-w-[30%] shrink-0' : 'max-w-[32%]')}>
          {index === 1 && hidden.length > 0 && <>
            <ChevronRight size={13} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button type="button" aria-label={t('folders.ancestors')} title={fullPath} className="shrink-0 rounded">
                  <MoreHorizontal size={14} />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="max-h-64 max-w-72 overflow-auto">
                {hidden.map((ancestor) => (
                  <DropdownMenuItem key={ancestor.id} onSelect={() => onSelect(ancestor.id)} title={ancestor.name}>
                    <span className="truncate">{ancestor.name}</span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </>}
          {index > 0 && <ChevronRight size={13} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />}
          {index === shown.length - 1
            ? <span aria-current="location" title={fullPath} className="truncate font-medium">{part.name}</span>
            : <button type="button" title={part.name} onClick={() => onSelect(part.id)}
                className="truncate rounded text-[var(--text-secondary)] hover:text-[var(--text-primary)]">{part.name}</button>}
        </div>
      ))}
    </nav>
  );
}

const SIDEBAR_DEFAULT_WIDTH = 208;
const SIDEBAR_MIN_WIDTH = 160;
const SIDEBAR_MAX_WIDTH = 384;
const SIDEBAR_MAX_INDENT = 3;

export function SkillFolderSidebar({ catalog, current, onSelect, onCreate, renderActions, canManage,
  drag, onContextMenu, onMenuKey }: {
  catalog: ReturnType<typeof useSkillFolderCatalog>;
  current: string | null;
  onSelect: (id: string | null) => void;
  onCreate?: () => void;
  renderActions: (folder: SkillFolder) => ReactNode;
  canManage: boolean;
  drag: ReturnType<typeof useSkillDrag>;
  onContextMenu: (event: MouseEvent, folder?: SkillFolder) => void;
  onMenuKey: (event: KeyboardEvent, folder?: SkillFolder) => void;
}) {
  const { t } = useTranslation('teamSkills');
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [showOnNarrow, setShowOnNarrow] = useState(false);
  const panelId = useId();
  const resize = useHorizontalResize({
    storageKey: 'team.skills.folderSidebarWidth',
    defaultWidth: SIDEBAR_DEFAULT_WIDTH,
    minWidth: SIDEBAR_MIN_WIDTH,
    maxWidth: SIDEBAR_MAX_WIDTH,
  });
  useEffect(() => {
    if (current === null) return;
    const parents = catalog.path(current).slice(0, -1);
    setExpanded((previous) => parents.every((parent) => previous.has(parent.id))
      ? previous
      : new Set([...previous, ...parents.map((parent) => parent.id)]));
  }, [catalog, current]);
  const { over, hovered } = drag;
  useEffect(() => {
    if (!hovered || expanded.has(hovered) || !catalog.children.get(hovered)?.length) return;
    const handle = window.setTimeout(() => setExpanded((previous) => new Set([...previous, hovered])), 550);
    return () => window.clearTimeout(handle);
  }, [catalog.children, expanded, hovered]);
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
  const roots = catalog.children.get(null) ?? [];
  const topLevel = catalog.counts.has(UNCATEGORIZED) ? roots : [...roots, catalog.byId.get(UNCATEGORIZED)!];
  const targetClass = 'rounded-md outline outline-1 -outline-offset-1 outline-[var(--focus-ring)] bg-[var(--surface-hover)]';
  const renderBranch = (folders: SkillFolder[], depth: number): ReactNode => (
    <ul className={cn('skill-folder-branch', depth <= SIDEBAR_MAX_INDENT && 'skill-folder-branch-indented')}>
      {folders.map((folder) => {
        const children = catalog.children.get(folder.id);
        const hasChildren = !!children?.length;
        const open = expanded.has(folder.id);
        const isFolder = folder.id !== UNCATEGORIZED;
        const draggable = canManage && isFolder;
        return (
          <li key={folder.id} className="relative min-w-0">
            <div {...drag.targetProps(folder.id)}
              className={cn('min-w-0', over === folder.id && targetClass)}
              draggable={draggable} data-skill-drag-source={draggable || undefined} onDragEnd={drag.finish}
              onDragStart={draggable ? (event) => drag.start(event, { kind: 'folder', id: folder.id }) : undefined}
              onContextMenu={isFolder ? (event) => onContextMenu(event, folder) : undefined}
              onKeyDown={isFolder ? (event) => onMenuKey(event, folder) : undefined}>
              <TreeRow label={folder.name} title={catalog.path(folder.id).map((part) => part.name).join(' / ')}
                icon={isFolder ? (open ? FolderOpen : Folder) : Inbox} selected={current === folder.id}
                expanded={hasChildren ? open : undefined} expandLabel={t(open ? 'folders.collapse' : 'folders.expand', { name: folder.name })}
                onActivate={() => select(folder.id)} onExpand={hasChildren ? () => toggle(folder.id) : undefined}
                trailing={count(catalog.counts.get(folder.id) ?? 0)} actions={isFolder ? renderActions(folder) : undefined} />
            </div>
            {open && children?.length ? renderBranch(children, depth + 1) : null}
          </li>
        );
      })}
    </ul>
  );
  const NarrowCaret = showOnNarrow ? ChevronDown : ChevronRight;

  return (
    <aside
      className={cn('skill-library-folders relative min-w-0 shrink-0 border-b border-[var(--border-default)] pb-2',
        resize.isDragging && 'cursor-col-resize select-none')}
      style={{ '--skill-folder-width': `${resize.width}px` } as CSSProperties}
      onContextMenu={(event) => onContextMenu(event)}
    >
      <ul aria-label={t('folders.heading')}>
        <li>
          <div className={cn('mb-0.5', over === null && targetClass)} {...drag.targetProps(null)}>
            <TreeRow label={t('folders.all')} icon={FolderOpen} selected={current === null} onActivate={() => select(null)}
              reserveExpandSpace={false}
              actions={<>
                <Button variant="secondary" tone="quiet" size="xs" aria-controls={panelId}
                  aria-label={t('folders.heading')} title={t('folders.heading')} aria-expanded={showOnNarrow}
                  onClick={() => setShowOnNarrow(!showOnNarrow)} className="skill-folder-toggle w-6 px-0">
                  <NarrowCaret size={13} />
                </Button>
                {onCreate && <Button variant="secondary" tone="quiet" size="xs" className="w-6 px-0"
                  aria-label={t('folders.create')} title={t('folders.create')} onClick={onCreate}>
                  <Plus size={15} />
                </Button>}
              </>} />
          </div>
          <div id={panelId} className={cn('skill-folder-panel max-h-64 overflow-y-auto overflow-x-hidden', !showOnNarrow && 'hidden')}>
            {renderBranch(topLevel, 1)}
          </div>
        </li>
      </ul>
      {over !== undefined && <p className="truncate px-1 py-1 text-12 text-[var(--text-secondary)]" role="status"
        title={catalog.path(over).map((part) => part.name).join(' / ')}>
        {t('folders.dropHint', { name: over === null ? t('folders.root') : catalog.byId.get(over)?.name })}
      </p>}
      <div role="separator" aria-orientation="vertical" aria-label={t('folders.resize')}
        aria-valuemin={SIDEBAR_MIN_WIDTH} aria-valuemax={SIDEBAR_MAX_WIDTH} aria-valuenow={resize.width}
        tabIndex={0} title={t('folders.resize')} onDoubleClick={resize.resetWidth}
        onPointerDown={(event) => {
          const width = event.currentTarget.parentElement?.getBoundingClientRect().width;
          if (event.button === 0 && width && width < resize.width) resize.setWidth(Math.round(width));
          resize.handleDragStart(event);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Home') resize.resetWidth();
          else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
            const width = event.currentTarget.parentElement?.getBoundingClientRect().width || resize.width;
            resize.setWidth(Math.round(width) + (event.key === 'ArrowLeft' ? -16 : 16));
          }
          else return;
          event.preventDefault();
        }}
        className="skill-folder-resize absolute -end-1 inset-y-0 z-10 hidden w-2 cursor-col-resize touch-none hover:bg-[var(--border-default)] focus-visible:bg-[var(--border-default)]" />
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

interface SkillFolderSelectProps {
  folders: SkillFolder[];
  value: string | null;
  onChange: (value: string | null) => void;
  label: string;
  rootLabel: string;
  excludedId?: string;
  disabled?: boolean;
  inline?: boolean;
}

function FolderDestinationTree({ folders, value, onChange, rootLabel, excludedId, disabled }: SkillFolderSelectProps) {
  const { t } = useTranslation('teamSkills');
  const catalog = useSkillFolderCatalog(folders, EMPTY_SKILLS);
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState(() => new Set(catalog.path(value).slice(0, -1).map((folder) => folder.id)));
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const list = listRef.current;
    const selected = list?.querySelector('[aria-current="true"]');
    if (!list || !selected) return;
    const bounds = list.getBoundingClientRect();
    const row = selected.getBoundingClientRect();
    if (row.bottom > bounds.bottom) list.scrollTop += row.bottom - bounds.bottom;
    else if (row.top < bounds.top) list.scrollTop -= bounds.top - row.top;
  }, [value]);
  const needle = query.trim().toLocaleLowerCase();
  const visible: { folder: SkillFolder; depth: number }[] = [];
  if (needle) {
    for (const folder of folders) {
      const path = catalog.path(folder.id);
      if (excludedId && path.some((part) => part.id === excludedId)) continue;
      if (path.map((part) => part.name).join(' / ').toLocaleLowerCase().includes(needle)) visible.push({ folder, depth: 0 });
    }
  } else {
    const stack = (catalog.children.get(null) ?? []).map((folder) => ({ folder, depth: 0 })).reverse();
    while (stack.length) {
      const row = stack.pop()!;
      if (row.folder.id === excludedId) continue;
      visible.push(row);
      if (!expanded.has(row.folder.id)) continue;
      const children = catalog.children.get(row.folder.id) ?? [];
      for (let i = children.length - 1; i >= 0; i--) stack.push({ folder: children[i], depth: row.depth + 1 });
    }
  }

  const toggle = (id: string) => setExpanded((previous) => {
    const next = new Set(previous);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  const check = <Check size={14} className="shrink-0 text-[var(--settings-theme-icon-active)]" aria-hidden />;
  const select = (id: string | null) => { if (!disabled) onChange(id); };
  const showRoot = !needle || rootLabel.toLocaleLowerCase().includes(needle);
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <Input size="sm" value={query} onChange={setQuery} ariaLabel={t('folders.searchFolders')}
        placeholder={t('folders.searchFolders')} disabled={disabled}
        onKeyDown={(event) => { if (event.key === 'Enter') event.preventDefault(); }} />
      <div ref={listRef} className="max-h-56 overflow-y-auto overflow-x-hidden rounded-lg border border-[var(--border-default)] p-1.5">
        {showRoot && <TreeRow label={rootLabel} icon={Folder} selected={value === null}
          onActivate={() => select(null)} trailing={value === null ? check : undefined} />}
        {visible.map(({ folder, depth }) => {
          const open = expanded.has(folder.id);
          const children = !needle && catalog.children.get(folder.id)?.some((child) => child.id !== excludedId);
          const path = catalog.path(folder.id).map((part) => part.name).join(' / ');
          return <TreeRow key={folder.id} label={needle ? path : folder.name} title={path}
            icon={open ? FolderOpen : Folder} depth={Math.min(depth, 5)} selected={value === folder.id}
            onActivate={() => select(folder.id)} expanded={children ? open : undefined}
            expandLabel={t(open ? 'folders.collapse' : 'folders.expand', { name: folder.name })}
            onExpand={children ? () => toggle(folder.id) : undefined} trailing={value === folder.id ? check : undefined} />;
        })}
        {!showRoot && !visible.length && <p className="px-2 py-3 text-center text-12 text-[var(--text-secondary)]">{t('folders.noFoldersFound')}</p>}
      </div>
    </div>
  );
}

export function SkillFolderSelect(props: SkillFolderSelectProps) {
  const { folders, value, onChange, label, rootLabel, disabled, inline } = props;
  const { t } = useTranslation('teamSkills');
  const inputId = useId();
  const [open, setOpen] = useState(false);
  const path = (value !== null && skillFolderPath(folders, value).map((part) => part.name).join(' / ')) || rootLabel;
  if (inline) {
    return (
      <div role="group" aria-label={label} className="flex min-w-0 flex-col gap-2 text-13">
        <FolderDestinationTree {...props} />
        <span className="truncate text-12 text-[var(--text-secondary)]" title={path}>{t('folders.targetPath', { path })}</span>
      </div>
    );
  }
  return (
    <div className="flex min-w-0 flex-col gap-1.5 text-13">
      <label htmlFor={inputId}>{label}</label>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button id={inputId} type="button" aria-label={label} disabled={disabled} title={path} className={selectTriggerClass()}>
            <span className="min-w-0 flex-1 truncate text-left">{path}</span>
            <ChevronDown size={14} className="shrink-0 text-[var(--settings-eye-icon)]" aria-hidden />
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" className="z-[10010] w-[var(--radix-popover-trigger-width)] max-w-[calc(100vw-40px)] p-2">
          <FolderDestinationTree {...props} onChange={(id) => { onChange(id); setOpen(false); }} />
        </PopoverContent>
      </Popover>
    </div>
  );
}

export type FolderAction =
  | { type: 'folder'; folder?: SkillFolder; parentId?: string }
  | { type: 'move-folder'; folder: SkillFolder }
  | { type: 'skills'; ids: string[]; folderId: string | null };

export function SkillFolderDialog({ action, folders, onClose, onSave }: {
  action: FolderAction;
  folders: SkillFolder[];
  onClose: () => void;
  onSave: (folderId: string | null, name: string) => Promise<void>;
}) {
  const { t } = useTranslation('teamSkills');
  const folder = action.type === 'skills' ? undefined : action.folder;
  const [name, setName] = useState(folder?.name ?? '');
  const [folderId, setFolderId] = useState(action.type === 'skills' ? action.folderId : folder?.parent_id ?? (action.type === 'folder' ? action.parentId : null) ?? null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const editing = action.type === 'folder';
  const chooseParent = action.type === 'move-folder' || (editing && !folder);
  const nameLength = Array.from(name.trim()).length;
  const invalidName = nameLength > FOLDER_NAME_MAX || name.trim() === '.' || name.trim() === '..'
    || Array.from(name.trim()).some((char) => char === '/' || char === '\\' || char.charCodeAt(0) < 32);
  const nameError = invalidName ? t('errors.team_skill_folder_invalid') : '';
  const title = t(editing ? (folder ? 'folders.rename' : 'folders.create') : 'folders.move');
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
        <Dialog.Content className="modal-panel fixed inset-0 z-[10000] m-auto h-fit w-[440px] max-w-[calc(100vw-32px)] max-h-[calc(100vh-32px)] overflow-y-auto p-5"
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
            {(!editing || chooseParent) && <SkillFolderSelect folders={folders} value={folderId} onChange={setFolderId}
              excludedId={folder?.id} disabled={saving} inline={!editing} label={t(editing ? 'folders.parent' : 'folders.destination')}
              rootLabel={t(chooseParent ? 'folders.root' : 'folders.uncategorized')} />}
            {(nameError || error) && <p role="alert" className="text-13 text-[var(--error-fg)]">{nameError || error}</p>}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="secondary" disabled={saving} onClick={onClose}>{t('common.cancel')}</Button>
              <Button type="submit" variant="primary" loading={saving} disabled={saving || (editing && (!nameLength || invalidName))}>{t(editing ? 'folders.save' : 'folders.commitMove')}</Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
