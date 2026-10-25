/**
 * Skill 详情（照 Multica skill-detail-page）：标题行「Skills › 名称」，正文顶上大标题 + 元信息（N 个文件 · N 名数字员工 · 更新于…）；
 * 左边文件分「主文件 / 支持文件」，支持文件按目录折叠；中间默认看渲染好的 Markdown，右上「预览 / 原文」切到原文才能改
 * （非 .md 文件、空文件直接是原文）。有没保存的修改时文件名后标「●」，Ctrl+S 保存，
 * 切文件或离开页面先问「继续编辑 / 放弃修改」；存好后保存按钮旁亮一下「✓ 已保存」。
 * 右侧栏是名称描述、来源（可「从来源更新」）、挂载它的数字员工（挂载 / 卸载 / 启用开关）和删除。
 * 只有创建者和团队空间 owner/admin 能改内容；挂载看的是能不能管那个数字员工。
 */
import { BookOpenText, Check, ChevronDown, ChevronRight, FilePlus, FileText, Folder, FolderOpen, RefreshCw, Trash2, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import { useBlocker, useNavigate, useParams } from 'react-router-dom';

import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { agentKindToVendor, VendorIcon } from '@/components/sidebar/VendorIcon';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Input, Textarea } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { teamApi } from '../api';
import { TeamPage } from '../components/TeamPage';
import { EmployeeAvatar } from '../employees/EmployeeAvatar';
import type { Engine } from '../employees/types';
import { OptionsPicker } from '../issues/pickers';
import { teamPath, useTeamSpaceId } from '../nav';
import {
  REFRESHABLE,
  SKILL_MD,
  originKey,
  skillErrorText,
  useTeamResource,
  type TeamSkillDetail,
} from '../skills/skills';
import { SkillLabels } from '../skills/SkillLabels';

interface EmployeeLite {
  id: string;
  name: string;
  avatar: string;
  engine: Engine;
  can_manage?: boolean;
}

interface FileEntry {
  id: string;
  path: string;
  content: string;
}

type Mode = 'preview' | 'raw';

const isMarkdown = (path: string) => /\.mdx?$/i.test(path);
/** 有内容的 .md 先看渲染效果；空文件、脚本这类没什么可预览，直接原文 */
const modeFor = (f: FileEntry): Mode => (isMarkdown(f.path) && f.content.trim() ? 'preview' : 'raw');
/** 预览里不显示 frontmatter（名称、描述在右侧栏） */
const stripFrontmatter = (text: string) => text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');

/** 存好后亮 2 秒 */
function useJustSaved(): [boolean, () => void] {
  const [on, setOn] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  return [on, () => {
    setOn(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setOn(false), 2000);
  }];
}

function SavedMark() {
  const { t } = useTranslation('teamSkills');
  return (
    <span role="status" className="flex items-center gap-1 text-12 text-[var(--text-secondary)]">
      <Check size={13} />
      {t('detail.saved')}
    </span>
  );
}

export function SkillDetailPage() {
  const { t } = useTranslation('teamSkills');
  const { skillId = '' } = useParams<{ skillId: string }>();
  const path = `/team/v1/skills/${encodeURIComponent(skillId)}`;
  const { data: skill, error, refresh, setData } = useTeamResource<TeamSkillDetail | null>(
    path, null, (type) => type.startsWith('skill:') || type.startsWith('employee:'));

  if (error) {
    return (
      <TeamPage title={t('title')}>
        <p className="p-6 text-13 text-[var(--error-fg)]" role="alert">{skillErrorText(t, error)}</p>
      </TeamPage>
    );
  }
  if (!skill) return <TeamPage title={t('title')} />;
  return <SkillDetail key={skill.id} skill={skill} path={path} refresh={refresh} setData={setData} />;
}

function SkillDetail({ skill, path, refresh, setData }: {
  skill: TeamSkillDetail;
  path: string;
  refresh: () => void;
  setData: Dispatch<SetStateAction<TeamSkillDetail | null>>;
}) {
  const { t, i18n } = useTranslation('teamSkills');
  const spaceId = useTeamSpaceId();
  const navigate = useNavigate();
  const { confirm, confirmThree } = useConfirmDialog();
  const files = useMemo<FileEntry[]>(() => [{ id: '', path: SKILL_MD, content: skill.content }, ...skill.files], [skill]);
  const [selected, setSelected] = useState(SKILL_MD);
  const [mode, setMode] = useState<Mode>(() => modeFor(files[0]));
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, markSaved] = useJustSaved();
  const [refreshing, setRefreshing] = useState(false);
  const [newPath, setNewPath] = useState<string | null>(null);
  const leaving = useRef(false);

  const current = files.find((f) => f.path === selected) ?? files[0];
  const text = draft ?? current.content;
  const dirty = skill.can_manage && draft !== null && draft !== current.content;
  const fail = (e: unknown) => toast.error(skillErrorText(t, e));

  const save = async (): Promise<boolean> => {
    if (!dirty) return true;
    setSaving(true);
    try {
      if (current.path === SKILL_MD) {
        setData(await teamApi.put<TeamSkillDetail>(path, { content: text }));
      } else {
        await teamApi.put(`${path}/files`, { path: current.path, content: text });
        // 先就地换上新内容，免得等重取的这一下闪回旧内容
        setData((prev) => prev && { ...prev, files: prev.files.map((f) => (f.path === current.path ? { ...f, content: text } : f)) });
        refresh();
      }
      setDraft(null);
      markSaved();
      return true;
    } catch (e) {
      fail(e);
      return false;
    } finally {
      setSaving(false);
    }
  };

  /**
   * 没保存就要走（和数字员工详情同一套）：主按钮（Ctrl+Enter）是「继续编辑」，红字「放弃修改」才走；Esc、点外面也是继续编辑。
   * 要存就继续编辑后 Ctrl+S。返回能不能走。
   */
  const askLeave = async (): Promise<boolean> => {
    if (!dirty || !confirmThree) return true;
    const choice = await confirmThree({
      title: t('unsaved.title', { path: current.path }),
      description: t('unsaved.body'),
      confirmText: t('unsaved.keep'),
      tertiaryText: t('unsaved.discard'),
      tertiaryTone: 'danger',
      showCancel: false,
      autoFocusConfirm: true,
    });
    if (choice !== 'tertiary') return false;
    setDraft(null);
    return true;
  };

  // 离开这个页面（点侧栏、面包屑、去员工详情）
  const blocker = useBlocker(({ currentLocation, nextLocation }) =>
    dirty && !leaving.current && currentLocation.pathname !== nextLocation.pathname);
  const latest = useRef(blocker);
  latest.current = blocker;
  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    void askLeave().then((ok) => (ok ? latest.current.proceed?.() : latest.current.reset?.()));
  }, [blocker.state]); // eslint-disable-line react-hooks/exhaustive-deps -- 只在刚被拦下时问一次

  // Ctrl+S / ⌘S 保存当前文件
  useEffect(() => {
    if (!skill.can_manage) return;
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 's') return;
      e.preventDefault();
      if (dirty && !saving) void save();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const openFile = (target: string) => {
    const go = () => {
      const f = files.find((x) => x.path === target);
      setSelected(target);
      setDraft(null);
      setMode(f ? modeFor(f) : 'raw');
    };
    if (target === current.path) return;
    void askLeave().then((ok) => ok && go());
  };

  const addFile = async () => {
    const name = (newPath ?? '').trim();
    if (!name) return setNewPath(null);
    if (!(await askLeave())) return;
    try {
      await teamApi.put(`${path}/files`, { path: name, content: '' });
      setNewPath(null);
      refresh();
      setSelected(name);
      setDraft(null);
      setMode('raw');
    } catch (e) {
      fail(e);
    }
  };

  const removeFile = async () => {
    const ok = await confirm({
      title: t('detail.deleteFileTitle', { path: current.path }),
      description: t('detail.deleteFileDesc'),
      confirmText: t('detail.delete'),
      confirmVariant: 'destructive',
    });
    if (!ok) return;
    try {
      await teamApi.del(`${path}/files/${encodeURIComponent(current.id)}`);
      setSelected(SKILL_MD);
      setDraft(null);
      setMode(modeFor(files[0]));
      refresh();
    } catch (e) {
      fail(e);
    }
  };

  const removeSkill = async () => {
    const ok = await confirm({
      title: t('detail.deleteTitle', { name: skill.name }),
      description: t('detail.deleteDesc', { count: skill.employees.length }),
      confirmText: t('detail.delete'),
      confirmVariant: 'destructive',
    });
    if (!ok) return;
    try {
      await teamApi.del(path);
      toast.success(t('detail.deleted'));
      leaving.current = true;
      navigate(teamPath(spaceId, 'skills'));
    } catch (e) {
      fail(e);
    }
  };

  const refreshFromSource = async () => {
    const ok = await confirm({
      title: t('detail.refreshTitle'),
      description: t('detail.refreshDesc'),
      confirmText: t('detail.refresh'),
    });
    if (!ok) return;
    setRefreshing(true);
    try {
      setData(await teamApi.post<TeamSkillDetail>(`${path}/refresh`));
      setDraft(null);
      toast.success(t('detail.refreshed'));
    } catch (e) {
      fail(e);
    } finally {
      setRefreshing(false);
    }
  };

  const canRefresh = skill.can_manage && !!skill.origin && REFRESHABLE.includes(skill.origin.type);
  const updated = new Date(skill.updated_at);
  const meta = [
    t('detail.fileCount', { count: files.length }),
    t('detail.employeeCount', { count: skill.employees.length }),
    !Number.isNaN(updated.getTime()) && t('detail.updatedAt', {
      when: updated.toLocaleString(i18n.language, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
    }),
  ].filter(Boolean).join(' · ');
  const md = isMarkdown(current.path);
  const showPreview = md && mode === 'preview';

  return (
    <TeamPage
      title={(
        <span className="flex min-w-0 items-center gap-1">
          <button
            type="button"
            style={WINDOW_NO_DRAG_STYLE}
            className="shrink-0 rounded px-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
            onClick={() => navigate(teamPath(spaceId, 'skills'))}
          >
            {t('title')}
          </button>
          <ChevronRight size={13} className="shrink-0 text-[var(--text-tertiary)]" />
          <span className="truncate">{skill.name}</span>
        </span>
      )}
      actions={
        <>
          {canRefresh && (
            <Button size="sm" variant="secondary" loading={refreshing} onClick={() => void refreshFromSource()}>
              <RefreshCw size={14} />
              {t('detail.refresh')}
            </Button>
          )}
          {skill.can_manage && (
            <Button size="sm" variant="secondary" tone="danger" onClick={() => void removeSkill()}>
              <Trash2 size={14} />
              {t('detail.delete')}
            </Button>
          )}
        </>
      }
      aside={<SkillAside skill={skill} spaceId={spaceId} onChanged={refresh} onSaved={setData} />}
    >
      <div className="flex h-full min-h-0 flex-col">
        <div className="flex shrink-0 items-center gap-3 border-b border-[var(--border-default)] px-5 py-4">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[var(--settings-btn-secondary-bg)] text-[var(--text-secondary)]">
            <BookOpenText size={18} strokeWidth={1.75} />
          </span>
          <div className="min-w-0">
            <h2 className="truncate text-lg font-medium leading-tight text-[var(--msg-assistant-text)]" title={skill.name}>{skill.name}</h2>
            <p className="mt-0.5 truncate text-12 text-[var(--text-secondary)]">{meta}</p>
          </div>
        </div>
        <div className="flex min-h-0 flex-1">
          <nav className="flex w-56 shrink-0 flex-col border-r border-[var(--border-default)]" aria-label={t('detail.files')}>
            <div className="flex items-center justify-between px-3 py-2 text-12 text-[var(--text-secondary)]">
              {t('detail.files')}
              {skill.can_manage && (
                <Button size="xxs" variant="secondary" tone="quiet" compact aria-label={t('detail.newFile')}
                  title={t('detail.newFile')} onClick={() => setNewPath('')}>
                  <FilePlus size={13} />
                </Button>
              )}
            </div>
            {newPath !== null && (
              <div className="px-2 pb-2">
                <Input size="sm" mono autoFocus ariaLabel={t('detail.newFile')} value={newPath} onChange={setNewPath}
                  placeholder="templates/report.md" onBlur={() => !newPath.trim() && setNewPath(null)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void addFile();
                    if (e.key === 'Escape') setNewPath(null);
                  }} />
                <p className="mt-1 px-1 text-11 text-[var(--text-tertiary)]">{t('detail.newFileHint')}</p>
              </div>
            )}
            <FileTree files={files} current={current.path} dirty={dirty} onOpen={openFile} />
          </nav>
          <section className="flex min-w-0 flex-1 flex-col">
            <div className="flex h-10 shrink-0 items-center gap-2 border-b border-[var(--border-default)] px-4">
              <span className="min-w-0 flex-1 truncate font-mono text-12 text-[var(--text-secondary)]">
                {current.path}
                {dirty && <span className="ml-1.5 text-[var(--warning-accent)]" title={t('detail.unsaved')}>●</span>}
              </span>
              {md && (
                <SegmentedControl<Mode>
                  aria-label={t('detail.viewMode')}
                  value={mode}
                  onValueChange={setMode}
                  height={26}
                  optionHeight={22}
                  options={[
                    { value: 'preview', label: t('detail.preview') },
                    { value: 'raw', label: t('detail.raw') },
                  ]}
                />
              )}
              {skill.can_manage && current.path !== SKILL_MD && (
                <Button size="xs" variant="secondary" tone="quiet" onClick={() => void removeFile()}>
                  {t('detail.deleteFile')}
                </Button>
              )}
              {saved && !dirty && <SavedMark />}
              {skill.can_manage && (
                <Button size="xs" variant="primary" disabled={!dirty} loading={saving} title="Ctrl+S"
                  onClick={() => void save()}>
                  {t('detail.save')}
                </Button>
              )}
            </div>
            <div className="min-h-0 flex-1 overflow-auto">
              {showPreview ? (
                text.trim() ? (
                  <div className="mx-auto w-full max-w-3xl px-8 py-6 text-15 leading-[1.6] text-[var(--msg-assistant-text)]">
                    <MarkdownRenderer content={stripFrontmatter(text)} workingDir="" allowPrivilegedLinks={false} />
                  </div>
                ) : (
                  <p className="px-8 py-6 text-13 text-[var(--text-tertiary)]">{t('detail.emptyPreview')}</p>
                )
              ) : (
                // 编辑区不垫白 / 黑框，直接落在面板上，和右侧属性栏一个质感
                <Textarea aria-label={current.path} value={text} onChange={setDraft} readOnly={!skill.can_manage}
                  placeholder={skill.can_manage ? t('detail.emptyPlaceholder') : undefined}
                  className="h-full min-h-80 resize-none rounded-none border-0 bg-transparent px-6 py-4 font-mono text-13 leading-[1.6] focus:ring-0" />
              )}
            </div>
          </section>
        </div>
      </div>
    </TeamPage>
  );
}

interface TreeNode {
  name: string;
  path: string;
  children: TreeNode[] | null;
}

/** 支持文件的路径拼成目录树：目录在前、同级按名字排 */
function buildTree(paths: string[]): TreeNode[] {
  const root: TreeNode[] = [];
  for (const full of paths) {
    const parts = full.split('/');
    let level = root;
    parts.forEach((name, i) => {
      const leaf = i === parts.length - 1;
      const at = parts.slice(0, i + 1).join('/');
      let node = level.find((n) => n.name === name && (n.children === null) === leaf);
      if (!node) {
        node = { name, path: at, children: leaf ? null : [] };
        level.push(node);
      }
      if (node.children) level = node.children;
    });
  }
  const sort = (nodes: TreeNode[]) => {
    nodes.sort((a, b) => Number(!a.children) - Number(!b.children) || a.name.localeCompare(b.name));
    nodes.forEach((n) => n.children && sort(n.children));
    return nodes;
  };
  return sort(root);
}

function FileTree({ files, current, dirty, onOpen }: {
  files: FileEntry[];
  current: string;
  dirty: boolean;
  onOpen: (path: string) => void;
}) {
  const { t } = useTranslation('teamSkills');
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const support = useMemo(() => buildTree(files.filter((f) => f.path !== SKILL_MD).map((f) => f.path)), [files]);
  const row = (depth: number) => ({ paddingLeft: 8 + depth * 14 });

  const fileRow = (path: string, name: string, depth: number) => (
    <li key={path}>
      <button type="button" onClick={() => onOpen(path)} title={path} style={row(depth)}
        className={cn('flex w-full items-center gap-1.5 rounded-md py-1 pr-2 text-left text-13 transition-colors',
          path === current
            ? 'bg-[var(--settings-btn-secondary-bg)] font-medium text-[var(--text-primary)]'
            : 'text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]')}>
        <FileText size={13} className="shrink-0 text-[var(--settings-theme-icon)]" />
        <span className="truncate font-mono text-12">{name}</span>
        {dirty && path === current && <span className="shrink-0 text-[var(--warning-accent)]" aria-hidden>●</span>}
      </button>
    </li>
  );
  const nodes = (list: TreeNode[], depth: number): ReactNode => list.map((n) => {
    if (!n.children) return fileRow(n.path, n.name, depth);
    const open = !collapsed.has(n.path);
    const Caret = open ? ChevronDown : ChevronRight;
    const Icon = open ? FolderOpen : Folder;
    return (
      <li key={n.path}>
        <button type="button" aria-expanded={open} style={row(depth)}
          onClick={() => setCollapsed((prev) => {
            const next = new Set(prev);
            if (!next.delete(n.path)) next.add(n.path);
            return next;
          })}
          className="flex w-full items-center gap-1 rounded-md py-1 pr-2 text-left text-13 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]">
          <Caret size={12} className="shrink-0" />
          <Icon size={13} className="shrink-0 text-[var(--settings-theme-icon)]" />
          <span className="truncate font-mono text-12">{n.name}</span>
        </button>
        {open && <ul className="flex flex-col gap-px">{nodes(n.children, depth + 1)}</ul>}
      </li>
    );
  });
  const heading = 'px-3 pb-1 pt-2 text-11 font-medium uppercase tracking-wider text-[var(--cmd-palette-item-meta)]';

  return (
    <div className="min-h-0 flex-1 overflow-auto px-1.5 pb-2">
      <div className={heading}>{t('detail.mainFile')}</div>
      <ul className="flex flex-col gap-px">{fileRow(SKILL_MD, SKILL_MD, 0)}</ul>
      {support.length > 0 && (
        <>
          <div className={cn(heading, 'mt-2')}>{t('detail.supportFiles', { count: files.length - 1 })}</div>
          <ul className="flex flex-col gap-px">{nodes(support, 0)}</ul>
        </>
      )}
    </div>
  );
}

function SkillAside({ skill, spaceId, onChanged, onSaved }: {
  skill: TeamSkillDetail;
  spaceId: string;
  onChanged: () => void;
  onSaved: (s: TeamSkillDetail) => void;
}) {
  const { t, i18n } = useTranslation('teamSkills');
  const navigate = useNavigate();
  const [name, setName] = useState(skill.name);
  const [description, setDescription] = useState(skill.description);
  const [employees, setEmployees] = useState<EmployeeLite[]>([]);
  const [saved, markSaved] = useJustSaved();
  useEffect(() => {
    setName(skill.name);
    setDescription(skill.description);
  }, [skill.name, skill.description]);
  useEffect(() => {
    teamApi
      .get<EmployeeLite[]>(`/team/v1/spaces/${encodeURIComponent(spaceId)}/employees`)
      .then((list) => setEmployees(Array.isArray(list) ? list : []))
      .catch(() => setEmployees([]));
  }, [spaceId, skill.employees.length]);

  const fail = (e: unknown) => toast.error(skillErrorText(t, e));
  const call = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      onChanged();
    } catch (e) {
      fail(e);
    }
  };
  const emp = (id: string) => `/team/v1/employees/${encodeURIComponent(id)}/skills`;
  const attached = new Set(skill.employees.map((e) => e.id));
  const attachable = employees.filter((e) => e.can_manage && !attached.has(e.id));
  const metaDirty = name.trim() !== skill.name || description.trim() !== skill.description;
  const origin = skill.origin;

  return (
    <div className="flex flex-col gap-5 p-4">
      <section className="flex flex-col gap-2">
        {skill.can_manage ? (
          <>
            <Input size="md" ariaLabel={t('fields.name')} value={name} maxLength={128} onChange={setName} />
            <Textarea aria-label={t('fields.description')} className="min-h-16" value={description}
              onChange={setDescription} placeholder={t('fields.description')} />
            {metaDirty ? (
              <Button size="xs" variant="primary" className="self-end" onClick={() => void (async () => {
                try {
                  onSaved(await teamApi.put<TeamSkillDetail>(`/team/v1/skills/${encodeURIComponent(skill.id)}`,
                    { name: name.trim(), description: description.trim() }));
                  markSaved();
                } catch (e) {
                  fail(e);
                }
              })()}>
                {t('detail.save')}
              </Button>
            ) : saved && (
              <span className="self-end"><SavedMark /></span>
            )}
          </>
        ) : (
          <p className="text-13 text-[var(--text-secondary)]">{skill.description || t('detail.noDescription')}</p>
        )}
      </section>

      <section className="flex flex-col gap-1 text-12">
        <div className="text-[var(--text-secondary)]">{t('detail.source')}</div>
        <div className="text-13">{t(originKey(origin))}</div>
        {origin?.source_url && <div className="break-all font-mono text-[var(--text-secondary)]">{origin.source_url}</div>}
        {origin?.source_path && <div className="break-all font-mono text-[var(--text-secondary)]">{origin.source_path}</div>}
        <div className="mt-2 text-[var(--text-secondary)]">
          {t('detail.createdBy', {
            name: skill.created_by_name, date: new Date(skill.created_at).toLocaleDateString(i18n.language),
          })}
        </div>
      </section>

      <SkillLabels spaceId={spaceId} skillId={skill.id} labels={skill.labels ?? []} canManage={skill.can_manage}
        onChanged={onChanged} />

      <section className="flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <span className="text-13 font-medium">{t('detail.employees', { count: skill.employees.length })}</span>
          {attachable.length > 0 && (
            <OptionsPicker
              align="end"
              width="w-80"
              selected={[]}
              ariaLabel={t('detail.attach')}
              trigger={<Button size="xs" variant="secondary">{t('detail.attach')}</Button>}
              options={attachable.map((e) => ({
                value: e.id,
                label: e.name,
                hint: e.name,
                icon: <EmployeeAvatar avatar={e.avatar ?? ''} name={e.name} size={18} />,
                trailing: (
                  <span aria-hidden>
                    <VendorIcon vendor={agentKindToVendor(e.engine)} size={12} />
                  </span>
                ),
              }))}
              onSelect={(id) => void call(() => teamApi.post(`${emp(id)}/add`, { skill_ids: [skill.id] }))}
            />
          )}
        </div>
        {skill.employees.length === 0 && <p className="text-12 text-[var(--text-secondary)]">{t('detail.noEmployees')}</p>}
        <ul className="flex flex-col gap-1">
          {skill.employees.map((e) => (
            <li key={e.id} className="flex items-center gap-2 text-13">
              <button type="button" title={e.name}
                className="flex min-w-0 flex-1 items-center gap-2 rounded-md text-left hover:underline"
                onClick={() => navigate(teamPath(spaceId, `employees/${encodeURIComponent(e.id)}`))}>
                <EmployeeAvatar avatar={e.avatar ?? ''} name={e.name} size={20} />
                <span className="truncate">{e.name}</span>
              </button>
              <Switch checked={e.enabled} disabled={!e.can_manage} aria-label={t('detail.enabledFor', { name: e.name })}
                onCheckedChange={(enabled) => void call(() =>
                  teamApi.put(`${emp(e.id)}/${encodeURIComponent(skill.id)}/enabled`, { enabled }))} />
              {e.can_manage && (
                <Button size="xxs" variant="secondary" tone="quiet" compact aria-label={t('detail.detach', { name: e.name })}
                  onClick={() => void call(() => teamApi.del(`${emp(e.id)}/${encodeURIComponent(skill.id)}`))}>
                  <X size={13} />
                </Button>
              )}
            </li>
          ))}
        </ul>
        <p className="text-12 text-[var(--text-secondary)]">{t('detail.nextRun')}</p>
      </section>
    </div>
  );
}
