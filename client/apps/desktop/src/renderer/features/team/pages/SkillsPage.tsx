/**
 * Skills 列表（照 Multica skills-page）：页头图标 + 标题 + 个数，表格垫卡片底（同项目列表）；
 * 名称列吃剩下的宽度（至少 240px），挂了它的数字员工写头像 + 名字，来源、创建者在窄窗口收起；
 * 按名称搜索，点一行进详情，右上角「新建 Skill」打开四种方式的新建对话框。
 * 工具条照 Multica skill-list-toolbar：按使用状态（已使用 / 未使用）、来源、数字员工、创建者、标签筛选，「显示」里排序和列开关，表头也能点着排。
 * 多选后底部浮条照 Multica skill-list-actions：「挂到数字员工」（选一名你能管的员工，把选中的都挂上，已全挂上的不能选）、
 * 「从来源更新」（逐个重新下载能更新的：GitHub / Skills.sh / ClawHub 来源且有权限，单个失败不影响其余）、「删除」（选中的都能管才可点，逐个删）。
 * 每行右端悬停出「⋯」（右键同一份菜单，照 Multica SkillRowActions）：挂到数字员工 ▸ 员工、从来源更新（能更新才有）、删除（能管才有），
 * 跟浮条是同一套逻辑，只是对象换成这一行。
 */
import { useQuery } from '@tanstack/react-query';
import { useVirtualizer } from '@tanstack/react-virtual';
import { BookOpenText, Folder, FolderPlus, FolderInput, MoreHorizontal, Plus, RefreshCw, Search, Trash2 } from 'lucide-react';
import { useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { agentKindToVendor, VendorIcon } from '@/components/sidebar/VendorIcon';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent,
  DropdownMenuSubTrigger, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { TeamTip } from '../components/TeamTip';
import { teamApi } from '../api';
import {
  countBy,
  countTrailing,
  filterRows,
  ListBatchBar,
  ListDisplayMenu,
  ListFilterMenu,
  SelectBox,
  sortRows,
  SortTh,
  useListView,
  useSelection,
  type ListView,
} from '../components/ListToolbar';
import { leaveToNative, useContextMenu } from '../components/contextMenu';
import { LoadFailed, SkeletonRows } from '../components/LoadStates';
import { TeamPage } from '../components/TeamPage';
import { savedScrollOffset, useListScrollRestore } from '../components/scrollRestore';
import { matchesPinyin } from '../employees/activity';
import { ActorFace, EmployeeProfileFace } from '../avatar/ActorAvatar';
import { AvatarStack } from '@/components/avatar/AvatarStack';
import type { Engine } from '../employees/types';
import { EmptyState, NoMatches } from '../inbox/EmptyState';
import { LabelChips, OptionsPicker } from '../issues/pickers';
import { teamPath, useTeamSpaceId } from '../nav';
import { skillKeys, skillListOptions } from '../query/pageQueries';
import { teamQueryClient } from '../query/client';
import { employeeListOptions, workspaceKeys } from '../query/queries';
import { CreateSkillDialog, SKILL_CREATE_METHODS, type SkillCreateMethod } from '../skills/CreateSkillDialog';
import { SkillFolderBreadcrumb, SkillFolderDialog, SkillFolderSidebar, UNCATEGORIZED,
  useSkillFolderCatalog, useSkillFolders, type FolderAction, type SkillFolder } from '../skills/SkillFolders';
import { useSkillDrag, type SkillDrag, type SkillDropTarget } from '../skills/useSkillDrag';
import { useSpace } from '../spaces/useSpace';
import { OriginLabel } from '../skills/OriginLabel';
import { REFRESHABLE, skillErrorText, type TeamSkill } from '../skills/skills';

interface SkillEmployeeLite {
  id: string;
  name: string;
  avatar: string;
  engine?: Engine;
  can_manage?: boolean;
  archived_at?: string | null;
  skills?: { id: string }[];
}

type SortField = 'name' | 'usedBy' | 'updated' | 'created';
type Column = 'usedBy' | 'source' | 'createdBy' | 'updated' | 'created';
/** 照 Multica SKILL_SORT_DEFAULT_DIRECTION；默认显示的列沿用改版前的表格（Multica 默认还藏起来源） */
const SORT_DIR = { name: 'asc', usedBy: 'desc', updated: 'desc', created: 'desc' } as const;
const DEFAULT_VIEW: ListView<SortField, Column> = { sort: 'updated', dir: 'desc', hidden: ['created'], filters: {} };
const COLUMNS: Column[] = ['usedBy', 'source', 'createdBy', 'updated', 'created'];
/** 表格一行的高度：名称 + 描述两行 */
const ROW_HEIGHT = 56;
const ORIGINS = ['manual', 'github', 'skills_sh', 'clawhub', 'runtime_local', 'solo'];

const sortValue = (field: SortField) => (s: TeamSkill): string | number =>
  field === 'usedBy' ? s.employee_count : field === 'updated' ? Date.parse(s.updated_at) : field === 'created' ? Date.parse(s.created_at) : s.name;

/** 挂了它的数字员工：一名写头像 + 名字，多名头像叠起来、超过 3 名补「+N」；没挂写 0 */
function UsedBy({ employees, count }: { employees: SkillEmployeeLite[]; count: number }) {
  if (employees.length === 0) return <span className="text-12 text-[var(--text-tertiary)]">{count}</span>;
  const names = employees.map((e) => e.name).join('、');
  if (employees.length === 1) {
    const e = employees[0];
    return (
      <span className="flex max-w-48 items-center gap-1.5 text-13 text-[var(--text-primary)]">
        <EmployeeProfileFace id={e.id} name={e.name} size="sm" />
        <span className="truncate" title={e.name}>{e.name}</span>
      </span>
    );
  }
  const shown = employees.slice(0, 3);
  return (
    <span className="flex items-center">
      <span className="sr-only">{names}</span>
      <AvatarStack size="sm">
        {shown.map((e) => (
          <EmployeeProfileFace key={e.id} id={e.id} name={e.name} size="sm" />
        ))}
      </AvatarStack>
      {employees.length > shown.length && (
        <span className="ml-1.5 text-12 text-[var(--text-secondary)]" title={names}>+{employees.length - shown.length}</span>
      )}
    </span>
  );
}

const updatable = (s: TeamSkill) => s.can_manage && !!s.origin && REFRESHABLE.includes(s.origin.type);

export function SkillsPage() {
  const { t, i18n } = useTranslation('teamSkills');
  const tl = useTranslation('team').t;
  const spaceId = useTeamSpaceId();
  const navigate = useNavigate();
  const { space } = useSpace(spaceId);
  const canManageFolders = space?.role === 'owner' || space?.role === 'admin';
  const folderQuery = useSkillFolders(spaceId);
  const { folders } = folderQuery;
  const [folderAction, setFolderAction] = useState<FolderAction | null>(null);
  const [selectedFolder, setSelectedFolder] = useState<string | null>(null);
  const [createIn, setCreateIn] = useState<string | null>(null);
  const foldersUrl = `/team/v1/spaces/${encodeURIComponent(spaceId)}/skills/folders`;
  const [creating, setCreating] = useState<SkillCreateMethod | 'chooser' | null>(null);
  const [q, setQ] = useState('');
  const [updating, setUpdating] = useState(false);
  const { confirm } = useConfirmDialog();
  const skillsQuery = useQuery(skillListOptions(spaceId), teamQueryClient);
  const { data, error, isPending: loading } = skillsQuery;
  const refresh = () => void skillsQuery.refetch();
  const invalidateSkills = () => void teamQueryClient.invalidateQueries({ queryKey: skillKeys.all(spaceId) });
  // 「数字员工」列要头像和名字：员工列表里带着各自挂的 skill，反过来按 skill 归组（员工列表和别的页共用一份缓存）
  const employeesQuery = useQuery(employeeListOptions(spaceId), teamQueryClient);
  const invalidateEmployees = () => void teamQueryClient.invalidateQueries({ queryKey: workspaceKeys.employees(spaceId) });
  const employees = employeesQuery.data;
  const staff = useMemo(
    () => (Array.isArray(employees) ? (employees as SkillEmployeeLite[]).filter((e) => !e.archived_at) : []),
    [employees],
  );
  const usedBy = useMemo(() => {
    const map = new Map<string, SkillEmployeeLite[]>();
    for (const e of staff) {
      for (const s of e.skills ?? []) map.set(s.id, [...(map.get(s.id) ?? []), e]);
    }
    return map;
  }, [staff]);
  const list = useListView<SortField, Column>(`team.skills.view.${spaceId}`, DEFAULT_VIEW, SORT_DIR);
  const { view } = list;
  const skills = useMemo(() => (Array.isArray(data) ? data : []), [data]);
  const dims = useMemo(
    () => ({
      usage: (s: TeamSkill) => (s.employee_count > 0 ? 'used' : 'unused'),
      origin: (s: TeamSkill) => s.origin?.type ?? 'manual',
      employee: (s: TeamSkill) => (usedBy.get(s.id) ?? []).map((e) => e.id),
      creator: (s: TeamSkill) => s.created_by,
      label: (s: TeamSkill) => (s.labels ?? []).map((l) => l.id),
    }),
    [usedBy],
  );
  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const searched = skills.filter(
      (s) => !needle || s.name.toLowerCase().includes(needle) || matchesPinyin(s.name, needle) || s.description.toLowerCase().includes(needle));
    return sortRows(filterRows(searched, view.filters, dims), view.dir, sortValue(view.sort), (s) => s.name);
  }, [skills, q, view.filters, view.sort, view.dir, dims]);
  const filterDims = useMemo(() => {
    const counts = (dim: keyof typeof dims) => countBy(skills, dims[dim]);
    const usage = counts('usage');
    const origin = counts('origin');
    const employee = counts('employee');
    const creator = counts('creator');
    const label = counts('label');
    const labels = new Map(skills.flatMap((s) => s.labels ?? []).map((l) => [l.id, l]));
    return [
      { key: 'usage', label: t('filter.usage'), options: (['used', 'unused'] as const).map((u) => ({ value: u, label: t(`filter.${u}`), trailing: countTrailing(usage.get(u)) })) },
      { key: 'origin', label: t('table.source'), options: ORIGINS.filter((o) => origin.has(o)).map((o) => ({ value: o, label: t(`origin.${o}`), trailing: countTrailing(origin.get(o)) })) },
      {
        key: 'employee',
        label: t('table.usedBy'),
        options: staff.filter((e) => employee.has(e.id)).map((e) => ({
          value: e.id, label: e.name, icon: <ActorFace type="employee" id={e.id} name={e.name} size="sm" />, trailing: countTrailing(employee.get(e.id)),
        })),
      },
      {
        key: 'creator',
        label: t('table.createdBy'),
        options: [...creator].map(([id, n]) => {
          const name = skills.find((s) => s.created_by === id)?.created_by_name || id;
          return { value: id, label: name, icon: <ActorFace type="member" id={id} name={name} size="sm" />, trailing: countTrailing(n) };
        }),
      },
      {
        key: 'label',
        label: t('filter.labels'),
        options: [...labels.values()].map((l) => ({
          value: l.id, label: l.name, icon: <span className="size-2 shrink-0 rounded-full" style={{ background: l.color }} />, trailing: countTrailing(label.get(l.id)),
        })),
      },
    ].filter((d) => d.options.length > 0);
  }, [skills, staff, dims, t]);
  // 行高固定，只渲染可视区附近的行（Skill 多到几百个时不卡）
  const scrollRef = useRef<HTMLDivElement>(null);
  const scrollKey = `skills:${spaceId}`;
  const searching = !!q.trim();
  const catalog = useSkillFolderCatalog(folders, skills);
  const activeFolder = folders.length && selectedFolder !== null && catalog.byId.has(selectedFolder) ? selectedFolder : null;
  const displayedSkills = useMemo(() => searching || activeFolder === null ? rows : rows.filter(
    (skill) => catalog.path(catalog.placement(skill)).some((folder) => folder.id === activeFolder),
  ), [activeFolder, catalog, rows, searching]);
  const selectFolder = (id: string | null) => {
    setSelectedFolder(id);
    setQ('');
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  };
  const virtual = useVirtualizer({
    count: displayedSkills.length,
    getItemKey: (index) => displayedSkills[index].id,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 10,
    initialOffset: () => savedScrollOffset(scrollKey),
  });
  const attachScroll = useListScrollRestore(scrollKey, scrollRef, !loading && displayedSkills.length > 0);
  const virtualRows = virtual.getVirtualItems();
  const padTop = virtualRows.length > 0 ? virtualRows[0].start : 0;
  const padBottom = virtual.getTotalSize() - (virtualRows.at(-1)?.end ?? 0);
  const colSpan = 3 + COLUMNS.filter((c) => list.visible(c)).length;
  const sel = useSelection(displayedSkills.map((s) => s.id));
  const picked = displayedSkills.filter((s) => sel.selected.has(s.id));
  const open = (id: string) => navigate(teamPath(spaceId, `skills/${encodeURIComponent(id)}`));

  /** Multica UpdateSkillsDialog：逐个刷新、单个失败不中断；全部成功才清空选择，方便重试 */
  const updateFromSource = async (chosen: TeamSkill[] = picked) => {
    const targets = chosen.filter(updatable);
    const skipped = chosen.length - targets.length;
    const ok = await confirm({
      title: t('batch.updateTitle', { count: targets.length }),
      description: [t('batch.updateDesc'), skipped ? t('batch.updateSkipped', { count: skipped }) : ''].filter(Boolean).join(' '),
      confirmText: t('batch.update'),
    });
    if (!ok) return;
    setUpdating(true);
    let failed = 0;
    for (const s of targets) {
      try {
        await teamApi.post(`/team/v1/skills/${encodeURIComponent(s.id)}/refresh`);
      } catch {
        failed++;
      }
    }
    setUpdating(false);
    invalidateSkills();
    if (failed === 0) {
      toast.success(t('batch.updated', { count: targets.length }));
      if (chosen === picked) sel.clear();
    } else {
      toast.error(t('batch.partial', { count: targets.length - failed, failed }));
    }
  };

  /** Multica AddToAgentDialog：只列能管的员工；接口是「确保挂上」，只补缺的那些 */
  const attachable = staff.filter((e) => e.can_manage && !e.archived_at);
  const attachTo = async (id: string, chosen: TeamSkill[] = picked) => {
    const emp = attachable.find((e) => e.id === id);
    if (!emp) return;
    const has = new Set((emp.skills ?? []).map((s) => s.id));
    const missing = chosen.filter((s) => !has.has(s.id)).map((s) => s.id);
    try {
      await teamApi.post(`/team/v1/employees/${encodeURIComponent(id)}/skills/add`, { skill_ids: missing });
      toast.success(t('batch.attached', { name: emp.name }));
      invalidateSkills();
      invalidateEmployees();
    } catch (e) {
      toast.error(skillErrorText(t, e));
    }
  };

  const allDeletable = picked.every((s) => s.can_manage);
  /** Multica DeleteSkillsDialog：逐个删，单个失败不影响其余 */
  const removePicked = async (chosen: TeamSkill[] = picked) => {
    const count = chosen.length;
    const ok = await confirm({
      title: t('batch.deleteTitle', { count }),
      description: t('batch.deleteDesc', { count }),
      confirmText: t('detail.delete'),
      confirmVariant: 'destructive',
    });
    if (!ok) return;
    let failed = 0;
    for (const s of chosen) await teamApi.del(`/team/v1/skills/${encodeURIComponent(s.id)}`).catch(() => failed++);
    if (failed) toast.error(t('batch.deletePartial', { count: count - failed, failed }));
    else toast.success(t('batch.deleted', { count }));
    if (chosen === picked) sel.clear();
    invalidateSkills();
  };

  const moveSkills = (chosen: TeamSkill[]) => setFolderAction({
    type: 'skills', ids: chosen.map((skill) => skill.id), folderId: chosen.length === 1 ? chosen[0].folder_id ?? null : null,
  });
  const move = async (source: SkillDrag, destination: SkillDropTarget) => {
    if (source.kind === 'folder') {
      await teamApi.put(`${foldersUrl}/${encodeURIComponent(source.id)}`, { parent_id: destination });
    } else {
      await teamApi.post(`/team/v1/spaces/${encodeURIComponent(spaceId)}/skills/move`, {
        skill_ids: source.ids, folder_id: destination === UNCATEGORIZED ? null : destination,
      });
      sel.clear();
    }
    toast.success(t('folders.moved', { name: destination === null
      ? t('folders.root')
      : catalog.path(destination).map((part) => part.name).join(' / ') }));
    invalidateSkills();
  };
  const canDrop = (source: SkillDrag, destination: SkillDropTarget) => {
    if (destination !== null && !catalog.byId.has(destination)) return false;
    if (source.kind === 'skills') {
      return destination !== null && source.ids.some((id) => {
        const skill = skills.find((item) => item.id === id);
        return skill && catalog.placement(skill) !== destination;
      });
    }
    const folder = catalog.byId.get(source.id);
    if (!canManageFolders || !folder || destination === UNCATEGORIZED || folder.parent_id === destination) return false;
    return !catalog.path(destination).some((part) => part.id === folder.id)
      && !(catalog.children.get(destination) ?? []).some((sibling) => sibling.name.toLowerCase() === folder.name.toLowerCase());
  };
  const drag = useSkillDrag(canDrop, async (source, destination) => {
    try {
      await move(source, destination);
    } catch (cause) {
      toast.error(skillErrorText(t, cause));
    }
  });
  const saveFolderAction = async (targetId: string | null, name: string) => {
    if (folderAction?.type === 'folder') {
      const body = { name, parent_id: targetId };
      if (folderAction.folder) {
        await teamApi.put(`${foldersUrl}/${encodeURIComponent(folderAction.folder.id)}`, { name });
      } else {
        await teamApi.post(foldersUrl, body);
      }
      invalidateSkills();
    } else if (folderAction?.type === 'move-folder') {
      await move({ kind: 'folder', id: folderAction.folder.id }, targetId);
    } else if (folderAction?.type === 'skills') {
      await move({ kind: 'skills', ids: folderAction.ids }, targetId ?? UNCATEGORIZED);
    }
  };
  const newSkillIn = (id: string | null) => { setCreateIn(id || null); setCreating('chooser'); };
  const deleteFolder = async (folder: SkillFolder) => {
    const approved = await confirm({
      title: t('folders.deleteTitle', { name: folder.name }),
      confirmText: t('folders.delete'),
      confirmVariant: 'destructive',
    });
    if (!approved) return;
    try {
      await teamApi.del(`${foldersUrl}/${encodeURIComponent(folder.id)}`);
      invalidateSkills();
    } catch (cause) {
      toast.error(skillErrorText(t, cause));
    }
  };
  const folderItems = (folder?: SkillFolder, parentId?: string | null) => (
    <>
      <DropdownMenuItem onSelect={() => newSkillIn(folder?.id ?? parentId ?? null)}>{t('new')}</DropdownMenuItem>
      {canManageFolders && <>
        <DropdownMenuItem onSelect={() => setFolderAction({ type: 'folder', parentId: (folder?.id ?? parentId) || undefined })}>
          {t(folder || parentId ? 'folders.createChild' : 'folders.create')}
        </DropdownMenuItem>
        {folder && <>
          <DropdownMenuItem onSelect={() => setFolderAction({ type: 'folder', folder })}>{t('folders.rename')}</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setFolderAction({ type: 'move-folder', folder })}>{t('folders.move')}</DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            disabled={folders.some((item) => item.parent_id === folder.id) || skills.some((skill) => skill.folder_id === folder.id)}
            onSelect={() => void deleteFolder(folder)}>{t('folders.delete')}</DropdownMenuItem>
        </>}
      </>}
    </>
  );
  const folderCtx = useContextMenu();
  const [folderMenuTarget, setFolderMenuTarget] = useState<{ folder?: SkillFolder; parentId?: string | null }>({});
  const openFolderMenu = (event: MouseEvent, folder?: SkillFolder, parentId?: string | null) => {
    if (leaveToNative(event)) return;
    if (folder) event.stopPropagation();
    setFolderMenuTarget({ folder, parentId });
    folderCtx.onContextMenu(event);
  };
  const folderMenuKey = (event: KeyboardEvent, folder?: SkillFolder) =>
    folderCtx.onMenuKey(event, () => setFolderMenuTarget({ folder, parentId: folder ? undefined : activeFolder }));
  const folderMenu = (folder: SkillFolder) => (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="xs" variant="secondary" tone="quiet" compact aria-label={t('folders.actions', { name: folder.name })}
          className="absolute end-0 top-1/2 -translate-y-1/2 bg-[var(--surface-hover)] pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100 data-[state=open]:pointer-events-auto data-[state=open]:opacity-100">
          <MoreHorizontal size={16} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">{folderItems(folder)}</DropdownMenuContent>
    </DropdownMenu>
  );
  const newFolder = canManageFolders && (
    <Button variant="secondary" tone="quiet" size="sm" onClick={() => setFolderAction({ type: 'folder' })}>
      <FolderPlus size={14} />{t('folders.create')}
    </Button>
  );

  /** 行菜单（悬停的「⋯」和右键共用）：和浮条同一套逻辑，对象是这一行 */
  const ctx = useContextMenu();
  const [menuId, setMenuId] = useState<string | null>(null);
  const rowItems = (s: TeamSkill) => (
    <>
      <DropdownMenuSub>
        <DropdownMenuSubTrigger className="gap-2" disabled={attachable.length === 0}>
          <Plus size={14} />{t('detail.attachTo')}
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="max-h-72 min-w-48 overflow-auto">
          {attachable.map((e) => {
            const has = (e.skills ?? []).some((x) => x.id === s.id);
            return (
              <DropdownMenuItem key={e.id} className="gap-2" disabled={has} onSelect={() => void attachTo(e.id, [s])}>
                <ActorFace type="employee" id={e.id} name={e.name} size="sm" />
                <span className="min-w-0 flex-1 truncate">{e.name}</span>
                {has && <span className="shrink-0 text-xs text-[var(--text-tertiary)]">{t('batch.attachedAll')}</span>}
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuSubContent>
      </DropdownMenuSub>
      {updatable(s) && (
        <DropdownMenuItem className="gap-2" onSelect={() => void updateFromSource([s])}>
          <RefreshCw size={14} />{t('batch.update')}
        </DropdownMenuItem>
      )}
      {s.can_manage && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem className="gap-2" onSelect={() => moveSkills([s])}>
            <FolderInput size={14} />{t('folders.move')}
          </DropdownMenuItem>
          <DropdownMenuItem className="gap-2 text-[var(--error-fg)]" onSelect={() => void removePicked([s])}>
            <Trash2 size={14} />{t('detail.delete')}
          </DropdownMenuItem>
        </>
      )}
    </>
  );

  const empty = !loading && !error && (data ?? []).length === 0 && folders.length === 0;
  const createButton = (size: 'sm' | 'md') => (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="cta" size={size} compact>
          <Plus className="h-3.5 w-3.5" />
          {t('new')}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72">
        {SKILL_CREATE_METHODS.map(({ key, icon: Icon }) => (
          <DropdownMenuItem key={key} onSelect={() => { setCreateIn(searching ? null : activeFolder || null); setCreating(key); }}>
            <Icon size={15} className="mr-2 mt-0.5 shrink-0 self-start" aria-hidden />
            <span className="min-w-0 flex-1">
              <span className="block">{t('create.' + key + '.title')}</span>
              <span className="block text-11 text-[var(--text-secondary)]">{t('create.methodHelp.' + key)}</span>
            </span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
  const th = 'whitespace-nowrap px-2 py-2 font-normal';
  const td = 'whitespace-nowrap px-2 py-2';
  const show = list.visible;
  const columnLabel: Record<Column, string> = {
    usedBy: t('table.usedBy'), source: t('table.source'), createdBy: t('table.createdBy'), updated: t('table.updated'), created: t('table.created'),
  };
  const sortTh = (field: SortField, className: string) => (
    <SortTh className={className} label={field === 'name' ? t('table.name') : columnLabel[field]} active={view.sort === field}
      dir={view.dir} onSort={() => list.toggleSort(field)} />
  );
  const filtered = Object.values(view.filters).some((v) => v.length > 0);

  return (
    <TeamPage headerVariant="list"
      title={t('title')}
      icon={BookOpenText}
      count={loading ? undefined : t('count', { count: (data ?? []).length })}
      actions={!loading && (empty ? newFolder : createButton('md'))}
    >
      <div className="skill-library flex h-full flex-col px-6 py-4">
        {error && skills.length === 0 ? (
          <LoadFailed title={t('loadFailedTitle')} message={skillErrorText(t, error)} onRetry={refresh} />
        ) : folderQuery.isError && folderQuery.data === undefined ? (
          <LoadFailed onRetry={() => void folderQuery.refetch()} />
        ) : loading || folderQuery.isPending ? (
          <SkeletonRows rows={6} />
        ) : empty ? (
          <EmptyState icon={BookOpenText} title={t('empty.title')} hint={t('empty.description')} action={createButton('sm')} />
        ) : (
          <div className="skill-library-layout min-h-0 flex-1">
            {folders.length > 0 && <SkillFolderSidebar catalog={catalog} total={skills.length}
              current={searching ? null : activeFolder} onSelect={selectFolder} renderActions={folderMenu}
              canManage={canManageFolders} drag={drag} onContextMenu={openFolderMenu} onMenuKey={folderMenuKey}
              onCreate={canManageFolders ? () => setFolderAction({ type: 'folder' }) : undefined} />}
            <div className="flex min-h-0 min-w-0 flex-1 flex-col"
              onContextMenu={(event) => openFolderMenu(event, undefined, searching ? null : activeFolder)}>
            {folders.length > 0 && !searching && <div className="mb-3 py-1.5">
              <SkillFolderBreadcrumb path={catalog.path(activeFolder)} onSelect={selectFolder} />
            </div>}
            <div className="mb-3 flex flex-wrap items-center gap-2">
              <div className="w-72 max-w-full">
                <Input size="md" value={q} onChange={setQ} placeholder={t('folders.searchAll')} ariaLabel={t('search')}
                  trailing={<Search size={14} className="absolute right-3 top-1/2 -translate-y-1/2 text-[var(--text-tertiary)]" />} />
              </div>
              {(filtered || q.trim()) && (
                <span className="text-xs tabular-nums text-[var(--text-secondary)]" title={tl('list.resultTitle')}>
                  {tl('list.resultCount', { shown: displayedSkills.length, total: skills.length })}
                </span>
              )}
              <div className="ml-auto flex items-center gap-1">
                {folders.length === 0 && newFolder}
                <ListFilterMenu dims={filterDims} filters={view.filters} onToggle={list.toggleFilter} onClear={list.clearFilters} />
                <ListDisplayMenu<SortField, Column>
                  sorts={(['name', 'usedBy', 'updated', 'created'] as SortField[]).map((f) => ({ value: f, label: f === 'name' ? t('table.name') : columnLabel[f] }))}
                  sort={view.sort}
                  dir={view.dir}
                  onSort={list.setSort}
                  onDir={list.setDir}
                  columns={COLUMNS.map((c) => ({ value: c, label: columnLabel[c] }))}
                  visible={list.visible}
                  onToggleColumn={list.toggleColumn}
                />
              </div>
            </div>
            {displayedSkills.length === 0 && (filtered || searching) ? (
              <NoMatches
                title={t('noMatch')}
                hasFilters={filtered}
                hasSearch={!!q.trim()}
                onReset={() => {
                  setQ('');
                  list.clearFilters();
                }}
              />
            ) : displayedSkills.length === 0 ? (
              <EmptyState icon={BookOpenText} title={t('folders.empty')} />
            ) : (
              <div ref={attachScroll} className="min-h-0 overflow-auto rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)]">
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr className="group border-b border-[var(--border-default)] text-xs text-[var(--text-secondary)]">
                      <th className="w-8 py-2 pl-4 pr-1 font-normal">
                        <SelectBox checked={sel.all} indeterminate={sel.some} label={t('table.selectAll')} onChange={sel.toggleAll} />
                      </th>
                      {sortTh('name', th)}
                      {show('usedBy') && sortTh('usedBy', th)}
                      {/* 窄窗口先收起来源、创建者，名称不被挤 */}
                      {show('source') && <th className={cn(th, 'hidden lg:table-cell')}>{t('table.source')}</th>}
                      {show('createdBy') && <th className={cn(th, 'hidden lg:table-cell')}>{t('table.createdBy')}</th>}
                      {show('updated') && sortTh('updated', cn(th, 'pr-4'))}
                      {show('created') && sortTh('created', cn(th, 'pr-4'))}
                      <th className="w-10 px-1" aria-hidden />
                    </tr>
                  </thead>
                  <tbody>
                    {padTop > 0 && <tr aria-hidden style={{ height: padTop }}><td colSpan={colSpan} /></tr>}
                    {virtualRows.map((v) => {
                      const s = displayedSkills[v.index];
                      const placement = catalog.placement(s);
                      const path = searching || (folders.length > 0 && placement !== activeFolder)
                        ? catalog.path(placement).map((folder) => folder.name)
                        : [];
                      const draggedSkills = sel.selected.has(s.id) ? picked : [s];
                      const draggable = folders.length > 0 && draggedSkills.every((skill) => skill.can_manage);
                      return (
                      <tr key={s.id} tabIndex={0} style={{ height: ROW_HEIGHT }} onClick={() => open(s.id)}
                        draggable={draggable} data-skill-drag-source={draggable || undefined} onDragEnd={drag.finish}
                        onDragStart={draggable ? (event) => drag.start(event, { kind: 'skills', ids: draggedSkills.map((skill) => skill.id) }) : undefined}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && e.target === e.currentTarget) open(s.id);
                          else ctx.onMenuKey(e, () => setMenuId(s.id));
                        }}
                        onContextMenu={(e) => {
                          setMenuId(s.id);
                          ctx.onContextMenu(e);
                        }}
                        className={cn('group cursor-pointer border-b border-[var(--border-default)] last:border-b-0 hover:bg-[var(--surface-hover)]',
                          sel.selected.has(s.id) && 'bg-[var(--surface-hover)]')}>
                        <td className="py-2 pl-4 pr-1" onClick={(e) => e.stopPropagation()}>
                          <SelectBox checked={sel.selected.has(s.id)} label={t('table.select', { name: s.name })} onChange={() => sel.toggle(s.id)} />
                        </td>
                        <td className="w-full max-w-0 px-2 py-2">
                          <div className="min-w-[240px]">
                            <div className="flex min-w-0 items-center gap-2">
                              <span className="truncate font-medium text-[var(--text-primary)]" title={s.name}>{s.name}</span>
                              {path.length > 0 && (
                                <button type="button" title={path.join(' / ')}
                                  onClick={(event) => { event.stopPropagation(); selectFolder(placement); }}
                                  className="inline-flex min-w-0 max-w-[60%] items-center gap-1 rounded-md border border-[var(--border-default)] bg-[var(--settings-btn-secondary-bg)] px-1.5 text-xs font-medium leading-4 text-[var(--text-primary)] hover:border-[var(--text-secondary)] focus-visible:ring-1 focus-visible:ring-[var(--focus-ring)]">
                                  <Folder size={12} className="shrink-0" aria-hidden />
                                  <span className="truncate">{path.join(' › ')}</span>
                                </button>
                              )}
                              {(s.labels ?? []).length > 0 && <LabelChips labels={s.labels} />}
                            </div>
                            {s.description && (
                              <div className="truncate text-12 text-[var(--text-secondary)]" title={s.description}>{s.description}</div>
                            )}
                          </div>
                        </td>
                        {show('usedBy') && (
                          <td className={td}>
                            <UsedBy employees={usedBy.get(s.id) ?? []} count={s.employee_count} />
                          </td>
                        )}
                        {show('source') && <td className={cn(td, 'hidden text-12 text-[var(--text-secondary)] lg:table-cell')}><OriginLabel origin={s.origin} /></td>}
                        {show('createdBy') && <td className={cn(td, 'hidden text-12 text-[var(--text-secondary)] lg:table-cell')}>{s.created_by_name}</td>}
                        {show('updated') && (
                          <td className={cn(td, 'pr-4 text-12 text-[var(--text-secondary)]')}>
                            {new Date(s.updated_at).toLocaleDateString(i18n.language)}
                          </td>
                        )}
                        {show('created') && (
                          <td className={cn(td, 'pr-4 text-12 text-[var(--text-secondary)]')}>
                            {new Date(s.created_at).toLocaleDateString(i18n.language)}
                          </td>
                        )}
                        <td className="px-1 py-2" onClick={(e) => e.stopPropagation()}>
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <button type="button" aria-label={t('table.rowMenu', { name: s.name })}
                                className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity hover:bg-[var(--surface-hover)] group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:bg-[var(--surface-hover)] data-[state=open]:opacity-100">
                                <MoreHorizontal size={16} />
                              </button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end" className="min-w-44">{rowItems(s)}</DropdownMenuContent>
                          </DropdownMenu>
                        </td>
                      </tr>
                      );
                    })}
                    {padBottom > 0 && <tr aria-hidden style={{ height: padBottom }}><td colSpan={colSpan} /></tr>}
                  </tbody>
                </table>
              </div>
            )}
            </div>
          </div>
        )}
      </div>
      {(() => {
        const menuSkill = skills.find((s) => s.id === menuId);
        return menuSkill && ctx.menu(rowItems(menuSkill));
      })()}
      {folderCtx.menu(folderItems(folderMenuTarget.folder, folderMenuTarget.parentId))}
      <ListBatchBar count={picked.length} onClear={sel.clear}>
        <TeamTip text={attachable.length === 0 ? t('batch.attachNone') : null}>
          <span className="inline-flex">
            <OptionsPicker
              align="center"
              width="w-80"
              selected={[]}
              ariaLabel={t('detail.attachTo')}
              options={attachable.map((e) => {
                const has = picked.filter((s) => (e.skills ?? []).some((x) => x.id === s.id)).length;
                const all = has === picked.length;
                return {
                  value: e.id,
                  label: e.name,
                  disabled: all,
                  hint: all ? t('batch.attachedAll') : undefined,
                  icon: <ActorFace type="employee" id={e.id} name={e.name} size="sm" />,
                  trailing: (
                    <span className="flex shrink-0 items-center gap-1.5 text-xs text-[var(--text-tertiary)]">
                      {has > 0 && !all && t('batch.attachedSome', { has, total: picked.length })}
                      {e.engine && <VendorIcon vendor={agentKindToVendor(e.engine)} size={12} />}
                    </span>
                  ),
                };
              })}
              onSelect={(id) => void attachTo(id)}
              trigger={
                <Button size="sm" variant="secondary" tone="quiet" disabled={attachable.length === 0}>
                  <Plus size={14} />
                  {t('detail.attachTo')}
                </Button>
              }
            />
          </span>
        </TeamTip>
        <TeamTip text={picked.some(updatable) ? null : t('batch.updateNone')}>
          <span className="inline-flex">
            <Button size="sm" variant="secondary" tone="quiet" loading={updating}
              disabled={!picked.some(updatable)}
              onClick={() => void updateFromSource()}>
              <RefreshCw size={14} />
              {t('batch.update')}
            </Button>
          </span>
        </TeamTip>
        <Button size="sm" variant="secondary" tone="quiet" disabled={!allDeletable}
          onClick={() => moveSkills(picked)}>
          <FolderInput size={14} />{t('folders.move')}
        </Button>
        <TeamTip text={allDeletable ? null : t('batch.deleteNoPermission')}>
          <span className="inline-flex">
            <Button size="sm" variant="secondary" tone="quiet" className="text-[var(--error-fg)]" disabled={!allDeletable}
              onClick={() => void removePicked()}>
              <Trash2 size={14} />
              {t('detail.delete')}
            </Button>
          </span>
        </TeamTip>
      </ListBatchBar>
      {folderAction && <SkillFolderDialog action={folderAction} folders={folders}
        onClose={() => setFolderAction(null)} onSave={saveFolderAction} />}
      {creating && (
        <CreateSkillDialog open initialMethod={creating} onOpenChange={(isOpen) => !isOpen && setCreating(null)} spaceId={spaceId} initialFolderId={createIn}
          onCreated={(skill) => open(skill.id)} />
      )}
    </TeamPage>
  );
}
