/**
 * FileTreeView — vscode-style lazy-expansion file tree.
 *
 * Layout per row:
 *   [chevron 12 / ghost 12] [icon 14] [name]
 *   indent = depth * 16 px
 *
 * Visual specs match ProjectNode + SessionItem in cc-agent sidebar:
 *   - h 7 (28 px) rounded-md
 *   - text-sm font-medium for selected, normal otherwise
 *   - hover bg sidebar-item-hover
 *   - selected bg sidebar-item-active
 *
 * Right-click context menu (虚拟 trigger 模式,与 ProjectNode 同款):
 *   - 文件夹 → New File / New Folder (callback 收到 parent relPath)
 *   - 文件   → Delete File / Copy File Path / Copy Relative Path
 *  实际副作用(IPC、确认弹窗、剪贴板写入、toast)由父层 props 注入,本组件
 *  只负责呼起菜单 + 派发事件。这样保持 FileTreeView 纯 UI 化。
 *
 * Inline new-file/folder UX (VSCode 风格):
 *   - 父层把 pendingCreate = { kind, parentRel } 传入,树会在父目录下方
 *     插入一个临时输入行(不发 IPC)。
 *   - 用户回车 / 失焦提交 → onPendingSubmit(name);Esc / 空提交 → onPendingCancel。
 *   - 真正的 IPC + 后续选中由 sidebar 负责;本组件只渲染 + 派发。
 *
 * Virtualization: deferred. Even at 700k total entries the *visible* set is
 * bounded by user expansion (typical: <200 visible rows). If profiling later
 * shows DOM cost, drop in @tanstack/react-virtual on the flat-rendered list.
 *
 * Keyboard: Enter/Space toggles folder or selects file. Arrow keys not yet
 * wired; future iteration.
 *
 * Tree-internal drag-move (when onMoveEntry is provided):
 *   - drag a file/folder onto another folder, a sibling file (uses its parent),
 *     or the tree blank area (root). Same-parent / self / descendant drops
 *     are rejected. Hovering a collapsed folder expands it after 600ms.
 *   - Composer mention drag stays on COMPOSER_MENTION_MIME; tree move uses
 *     TREE_MOVE_MIME + a module-level active payload for dragover.
 */

import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  ChevronDown,
  ChevronRight,
  Clipboard,
  ClipboardCopy,
  Download,
  File,
  Globe,
  FilePlus,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderTree,
  Eye,
  PanelRight,
  Pencil,
  Trash2,
  Upload,
} from 'lucide-react';

import { cn } from '@/lib/utils';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { COMPOSER_MENTION_MIME, encodeComposerMentionPayload } from '@/lib/composerMentionDrag';
import { isBrowserOpenablePath } from '../../../../shared/browserOpenableExts';
import { pickFileIcon, pickFolderIcon } from './lib/fileIcon';
import { isLightboxImagePath } from './lib/imageExt';
import {
  findEntryByRelPath,
  parentRelPath,
  resolveTreeMoveDestDir,
  type TreeMoveDropTarget,
} from './lib/fileMutationPaths';
import {
  beginTreeMove,
  encodeTreeMovePayload,
  endTreeMove,
  hasTreeMoveType,
  peekTreeMove,
  TREE_MOVE_MIME,
} from './lib/treeMoveDrag';
import type { DirEntry, UseFileTreeReturn } from './hooks/useFileTree';
import { useDelayedFlag } from './hooks/useDelayedFlag';
import {
  GIT_IGNORED_CLASS,
  GIT_KIND_CLASS,
  GIT_KIND_DOT_CLASS,
  GIT_KIND_I18N,
  GIT_KIND_LETTER,
  GIT_KIND_LETTER_CLASS,
  groupStatusByParent,
  mergeGhostEntries,
  resolveRowGitKind,
  shouldShowInChangesOnly,
  type GitDecorationKind,
} from './lib/gitDecorations';

const TREE_MOVE_HOVER_EXPAND_MS = 600;

export interface PendingCreate {
  kind: 'file' | 'folder';
  /** workdir-relative POSIX path of the parent folder; '' = root. */
  parentRel: string;
}

/**
 * Imperative API:让 caller(WorkdirBrowseSidebar / RSB file-browser plugin)能
 * 在筛选选中 / 跳转后,把目标文件行滚到视口中央。和 useFileTree.expandToPath
 * 配套用 —— 先展开父目录链让目标行渲染出来,再 scrollToPath 让用户看见。
 *
 * 不走 prop 信号(避免 caller 每次都需要做 signal++ 之类的 token 计数),用
 * forwardRef 直接 imperative 调,语义更直白。
 */
export interface FileTreeViewHandle {
  /** 找到 data-relpath 匹配的行,scrollIntoView({ block: 'center' })。
   *  目标行未渲染(父目录未展开 / 文件不存在)→ 静默 no-op,caller 应先调
   *  tree.expandToPath() 并等 React 渲染再调本方法(典型:两次 rAF 之间)。 */
  scrollToPath: (relPath: string) => void;
}

export interface FileTreeViewProps {
  tree: UseFileTreeReturn;
  /** Display name of the workdir rendered as the tree's root node. */
  rootName: string;
  /** Currently selected file relPath (from URL). Used to draw highlight. */
  selectedPath: string | null;
  /** Click on a file row → caller updates URL search param. */
  onSelectFile: (relPath: string) => void;
  /** 图片文件行的小眼睛操作；仅传入该能力的宿主显示。 */
  onPreviewImage?: (entry: DirEntry) => void;
  /** Right-click 文件夹 → 新建文件。parentRel 是被点中文件夹的 relPath。 */
  onNewFile?: (parentRel: string) => void;
  /** Right-click 文件夹 → 新建子文件夹。 */
  onNewFolder?: (parentRel: string) => void;
  /** Right-click 文件夹 / 空白根 → 上传本机文件到该目录。 */
  onUploadFiles?: (parentRel: string) => void;
  /** Right-click 文件夹 → 上传本机文件夹（递归保留相对路径）。 */
  onUploadFolder?: (parentRel: string) => void;
  /** Right-click 文件/文件夹/工作区根节点 → 下载到本机。空字符串表示工作区根。 */
  onDownload?: (relPath: string) => void;
  /** Right-click 文件/文件夹 → 删除条目。父层负责确认与副作用。 */
  onDeleteFile?: (entry: DirEntry) => void;
  /** Right-click 文件 → 复制 OS 绝对路径到剪贴板。 */
  onCopyFilePath?: (entry: DirEntry) => void;
  /** Right-click 文件 → 复制相对工作区根的路径到剪贴板(即 entry.relPath)。 */
  onCopyRelativePath?: (entry: DirEntry) => void;
  /** Right-click 文件/文件夹 → 在 OS 文件管理器中打开并选中该条目。 */
  onRevealInFolder?: (entry: DirEntry) => void;
  /** Right-click 文件 → 新开一个 RSB 文件浏览器 tab 并选中该文件。 */
  onOpenInFileBrowser?: (entry: DirEntry) => void;
  /** Right-click HTML 文件 → 在当前会话的侧边栏浏览器新开页签。 */
  onOpenInSidebarBrowser?: (entry: DirEntry) => void;
  /** Right-click 浏览器可渲染文件 → 交给系统浏览器打开。 */
  onOpenInBrowser?: (entry: DirEntry) => void;
  /** Right-click 文件/文件夹 → 重命名。父层负责进入 renaming 态。 */
  onRename?: (entry: DirEntry) => void;
  /** 树内拖到文件夹 / 文件父目录 / 根空白处。未传入则只保留拖进对话 mention。 */
  onMoveEntry?: (entry: DirEntry, destDirRel: string) => void;
  /**
   * 外部文件 / 文件夹从系统拖入文件树的上传落点。parentRel 是目标目录
   * ('' = 根);localPaths 是本机绝对路径(文件、文件夹都接受)。
   * 与 onMoveEntry 互斥分流:dataTransfer 带 Files 走上传,带 TREE_MOVE_MIME 走移动。
   */
  onUploadDrop?: (parentRel: string, localPaths: string[]) => void;
  /** Inline 输入态:有值时在 parentRel 下方插临时行。 */
  pendingCreate?: PendingCreate | null;
  /** 用户敲了非空 name + 回车 / 失焦时调用。 */
  onPendingSubmit?: (name: string) => void;
  /** Esc / 空内容失焦 / 父层主动取消。 */
  onPendingCancel?: () => void;
  /** 当前正处于重命名编辑态的 relPath;非 null 时该行渲染成内联 input。 */
  renamingPath?: string | null;
  /** 重命名 input 提交回调,新名(basename, 不含父路径)非空时触发。 */
  onRenameSubmit?: (newName: string) => void;
  /** Esc / 空内容失焦 / 父层主动取消。 */
  onRenameCancel?: () => void;
  /** AWB git decorations: path → kind. Missing = not a git change. */
  gitStatusByPath?: ReadonlyMap<string, GitDecorationKind>;
  /** Rolled-up kind for folders that contain dirty descendants. */
  gitFolderKinds?: ReadonlyMap<string, GitDecorationKind>;
  /** Paths ``git check-ignore`` marked ignored. ZCode greys the name only. */
  gitIgnoredPathSet?: ReadonlySet<string>;
  /** Precomputed "has dirty descendant" ancestor set (E6): O(1) per-row ghost typing. */
  gitDirtyAncestors?: ReadonlySet<string>;
  /** Hide files/folders that are not git changes. */
  gitChangesOnly?: boolean;
}

interface EntryRow {
  kind: 'entry';
  entry: DirEntry;
  depth: number;
}

interface PendingRow {
  kind: 'pending';
  pending: PendingCreate;
  depth: number;
}

type Row = EntryRow | PendingRow;

interface EntryMenuState {
  kind: 'entry';
  pos: { x: number; y: number };
  entry: DirEntry;
}

interface RootMenuState {
  kind: 'root';
  pos: { x: number; y: number };
}

type MenuState = EntryMenuState | RootMenuState;

function isHtmlPath(filePath: string): boolean {
  return /\.(html?|xhtml)$/i.test(filePath);
}

const EMPTY_GIT_STATUS = new Map<string, GitDecorationKind>();

/**
 * Walk the (entries Map × expanded Set) into a flat in-order list of rows
 * to render. Pure function — recomputed when either input changes.
 *
 * pendingCreate 注入位置:在父行被发出后立刻插一个 pending 行(深度 = 父行+1);
 * 父是 root('') 时插在最顶。这样视觉上 pending 行紧贴父目录,即使父目录里
 * 还没有任何 children 也能看到输入框,符合 VSCode 体验。
 */
function flattenTree(
  entries: ReadonlyMap<string, readonly DirEntry[]>,
  expanded: ReadonlySet<string>,
  pending: PendingCreate | null | undefined,
  gitStatusByPath?: ReadonlyMap<string, GitDecorationKind>,
  gitFolderKinds?: ReadonlyMap<string, GitDecorationKind>,
  gitChangesOnly?: boolean,
  gitDirtyAncestors?: ReadonlySet<string>,
): Row[] {
  const out: Row[] = [];
  const status = gitStatusByPath ?? EMPTY_GIT_STATUS;
  const folders = gitFolderKinds ?? EMPTY_GIT_STATUS;
  // 按父目录分桶一次,后面每个展开目录只取自己的候选桶,不再各自重扫整张 status。
  const byParent = groupStatusByParent(status);
  const childrenOf = (parentRel: string): readonly DirEntry[] => {
    const listed = entries.get(parentRel) ?? [];
    const merged = mergeGhostEntries(parentRel, listed, status, gitDirtyAncestors, byParent);
    if (!gitChangesOnly) return merged;
    return merged.filter((entry) => shouldShowInChangesOnly(entry.relPath, status, folders));
  };
  const root = childrenOf('');

  // Root-level pending 行:根节点本身由 view 单独渲染,这里从其子级开始。
  if (pending && pending.parentRel === '') {
    out.push({ kind: 'pending', pending, depth: 1 });
  }

  const visit = (list: readonly DirEntry[], depth: number) => {
    for (const entry of list) {
      out.push({ kind: 'entry', entry, depth });
      if (entry.type === 'directory') {
        // 嵌套 pending 行:父行 push 完之后立刻插 —— 不依赖 children 是否已加载,
        // 没加载时输入框单独悬挂在父下方,跟 VSCode 行为一致。
        if (pending && pending.parentRel === entry.relPath) {
          out.push({ kind: 'pending', pending, depth: depth + 1 });
        }
        if (expanded.has(entry.relPath)) {
          visit(childrenOf(entry.relPath), depth + 1);
        }
      }
    }
  };
  visit(root, 1);
  return out;
}

export const FileTreeView = forwardRef<FileTreeViewHandle, FileTreeViewProps>(function FileTreeView(
  {
    tree,
    rootName,
    selectedPath,
    onSelectFile,
    onPreviewImage,
    onNewFile,
    onNewFolder,
    onUploadFiles,
    onUploadFolder,
    onDownload,
    onDeleteFile,
    onCopyFilePath,
    onCopyRelativePath,
    onRevealInFolder,
    onOpenInFileBrowser,
    onOpenInSidebarBrowser,
    onOpenInBrowser,
    onRename,
    onMoveEntry,
    onUploadDrop,
    pendingCreate,
    onPendingSubmit,
    onPendingCancel,
    renamingPath,
    onRenameSubmit,
    onRenameCancel,
    gitStatusByPath,
    gitFolderKinds,
    gitIgnoredPathSet,
    gitDirtyAncestors,
    gitChangesOnly,
  },
  ref,
) {
  const { t } = useTranslation();
  const rows = useMemo(
    () =>
      flattenTree(
        tree.entries,
        tree.expanded,
        pendingCreate ?? null,
        gitStatusByPath,
        gitFolderKinds,
        gitChangesOnly,
        gitDirtyAncestors,
      ),
    [
      tree.entries,
      tree.expanded,
      pendingCreate,
      gitStatusByPath,
      gitFolderKinds,
      gitChangesOnly,
      gitDirtyAncestors,
    ],
  );

  const expandedForChangesOnlyRef = useRef(false);
  useEffect(() => {
    if (!gitChangesOnly) {
      expandedForChangesOnlyRef.current = false;
      return;
    }
    if (expandedForChangesOnlyRef.current || !gitFolderKinds || gitFolderKinds.size === 0) return;
    expandedForChangesOnlyRef.current = true;
    for (const rel of gitFolderKinds.keys()) {
      if (rel && !tree.expanded.has(rel)) tree.toggleFolder(rel);
    }
  }, [gitChangesOnly, gitFolderKinds, tree]);
  const [draggingRel, setDraggingRel] = useState<string | null>(null);
  const [dropTargetRel, setDropTargetRel] = useState<string | null>(null);
  const [rootExpanded, setRootExpanded] = useState(true);
  const hoverExpandTimerRef = useRef<number | null>(null);
  const hoverExpandRelRef = useRef<string | null>(null);

  const clearHoverExpandTimer = () => {
    if (hoverExpandTimerRef.current !== null) {
      window.clearTimeout(hoverExpandTimerRef.current);
      hoverExpandTimerRef.current = null;
    }
    hoverExpandRelRef.current = null;
  };

  const clearTreeMoveUi = () => {
    clearHoverExpandTimer();
    setDraggingRel(null);
    setDropTargetRel(null);
  };

  const lookupMoveEntry = (relPath: string): DirEntry | null =>
    findEntryByRelPath(tree.entries, relPath);

  const commitTreeMove = (destDirRel: string) => {
    const payload = peekTreeMove();
    if (!payload || !onMoveEntry) return;
    const entry = lookupMoveEntry(payload.relPath) ?? {
      name: payload.name,
      relPath: payload.relPath,
      type: payload.type,
      size: 0,
      mtimeMs: 0,
    };
    onMoveEntry(entry, destDirRel);
  };

  const scheduleHoverExpand = (relPath: string) => {
    if (!onMoveEntry) return;
    if (tree.expanded.has(relPath) || tree.loadingPaths.has(relPath)) {
      if (hoverExpandRelRef.current === relPath) clearHoverExpandTimer();
      return;
    }
    if (hoverExpandRelRef.current === relPath && hoverExpandTimerRef.current !== null) return;
    clearHoverExpandTimer();
    hoverExpandRelRef.current = relPath;
    hoverExpandTimerRef.current = window.setTimeout(() => {
      hoverExpandTimerRef.current = null;
      hoverExpandRelRef.current = null;
      tree.toggleFolder(relPath);
    }, TREE_MOVE_HOVER_EXPAND_MS);
  };

  useEffect(
    () => () => {
      clearHoverExpandTimer();
    },
    [],
  );

  // 单个 dropdown 实例,通过虚拟 trigger 在右键位置显示。同一时间只可能有
  // 一个右键菜单打开,把状态提到 view 顶层而不是每行一个,避免 N 个
  // DropdownMenu 实例的额外开销。
  const [menu, setMenu] = useState<MenuState | null>(null);
  const close = () => setMenu(null);
  const canOpenEntryInSidebarBrowser = (entry: DirEntry): boolean =>
    entry.type === 'file' && Boolean(onOpenInSidebarBrowser) && isHtmlPath(entry.relPath);
  const canOpenEntryInBrowser = (entry: DirEntry): boolean =>
    entry.type === 'file' && Boolean(onOpenInBrowser) && isBrowserOpenablePath(entry.relPath);
  const hasContextActions = (entry: DirEntry): boolean => {
    if (entry.type === 'directory') {
      return Boolean(
        onNewFile ||
        onNewFolder ||
        onUploadFiles ||
        onUploadFolder ||
        onDownload ||
        onRename ||
        onRevealInFolder ||
        onDeleteFile,
      );
    }
    return Boolean(
      onOpenInFileBrowser ||
      canOpenEntryInSidebarBrowser(entry) ||
      onCopyFilePath ||
      onCopyRelativePath ||
      onDownload ||
      onRename ||
      onRevealInFolder ||
      canOpenEntryInBrowser(entry) ||
      onDeleteFile,
    );
  };

  // scroll 容器 ref —— scrollToPath 在容器内 querySelector 找到目标行,再
  // scrollIntoView(用容器自己的 scroll,不是 window scroll)。
  const containerRef = useRef<HTMLDivElement>(null);
  // 首载 loading 延迟门控:本地到不了 300ms 保持空白,SSH / device-link 慢
  // 通道超时后浮现 spinner(见 useDelayedFlag 注释)。
  const showInitialSpinner = useDelayedFlag(tree.initialLoading);
  useImperativeHandle(
    ref,
    () => ({
      scrollToPath: (relPath: string) => {
        const container = containerRef.current;
        if (!container) return;
        // CSS.escape 防 relPath 里的 `.` / `/` / `[]` 等被 querySelector 当成
        // CSS 语法解析(实际 .pen / node_modules/foo 等路径常带这类字符)。
        const sel = `[data-relpath="${CSS.escape(relPath)}"]`;
        const el = container.querySelector<HTMLElement>(sel);
        if (!el) return; // 行未渲染(父目录未展开 / 文件不存在),静默 no-op
        // block: 'nearest' 是"已在视口内就不动";筛选场景里命中文件大概率不
        // 在当前 scroll 位置,改成 'center' 把它放到中部更醒目。
        el.scrollIntoView({ block: 'center', behavior: 'smooth' });
      },
    }),
    [],
  );

  /** dataTransfer 是否携带外部文件(区别于树内移动的自定义 MIME)。 */
  const hasExternalFilePayload = (types: ArrayLike<string>): boolean => {
    for (let i = 0; i < types.length; i++) {
      if (types[i] === 'Files') return true;
    }
    return false;
  };

  /** 从拖入的 dataTransfer 收集本机绝对路径(文件、文件夹都取)。 */
  const collectDroppedPaths = (event: DragEvent): string[] => {
    const paths: string[] = [];
    const items = event.dataTransfer.items;
    if (items && items.length > 0) {
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item.kind !== 'file') continue;
        const file = item.getAsFile?.();
        if (!file) continue;
        let absPath = '';
        try {
          absPath = window.electronAPI.getFilePath(file);
        } catch {
          absPath = '';
        }
        if (absPath) paths.push(absPath);
      }
    }
    if (paths.length === 0 && event.dataTransfer.files.length > 0) {
      for (let i = 0; i < event.dataTransfer.files.length; i++) {
        let absPath = '';
        try {
          absPath = window.electronAPI.getFilePath(event.dataTransfer.files[i]);
        } catch {
          absPath = '';
        }
        if (absPath) paths.push(absPath);
      }
    }
    return paths;
  };

  const menuEntry = menu?.kind === 'entry' ? menu.entry : null;
  const isFolderMenu = menuEntry?.type === 'directory';
  const isRootMenu = menu?.kind === 'root';

  const applyTreeMoveOver = (
    event: DragEvent,
    target: Parameters<typeof resolveTreeMoveDestDir>[1],
    hoverFolderRel?: string,
  ) => {
    // 外部文件 → 上传落点(与树内移动互斥分流)。
    if (hasExternalFilePayload(event.dataTransfer.types)) {
      if (!onUploadDrop) return false;
      event.preventDefault();
      event.stopPropagation();
      const destDirRel =
        target.type === 'root'
          ? ''
          : target.type === 'directory'
            ? target.relPath
            : parentRelPath(target.relPath);
      event.dataTransfer.dropEffect = 'copy';
      setDropTargetRel(destDirRel);
      if (hoverFolderRel) scheduleHoverExpand(hoverFolderRel);
      else clearHoverExpandTimer();
      return true;
    }
    if (!onMoveEntry || !(hasTreeMoveType(event.dataTransfer.types) || peekTreeMove())) {
      return false;
    }
    const payload = peekTreeMove();
    if (!payload) return false;
    const destDirRel = resolveTreeMoveDestDir(payload.relPath, target);
    event.preventDefault();
    event.stopPropagation();
    if (destDirRel === null) {
      event.dataTransfer.dropEffect = 'none';
      setDropTargetRel(null);
      clearHoverExpandTimer();
      return true;
    }
    event.dataTransfer.dropEffect = 'move';
    setDropTargetRel(destDirRel);
    if (hoverFolderRel) scheduleHoverExpand(hoverFolderRel);
    else clearHoverExpandTimer();
    return true;
  };

  const handleTreeDrop = (
    event: DragEvent,
    target: Parameters<typeof resolveTreeMoveDestDir>[1],
  ) => {
    // 外部文件 → 上传到落点目录。
    if (hasExternalFilePayload(event.dataTransfer.types)) {
      if (!onUploadDrop) return;
      event.preventDefault();
      event.stopPropagation();
      const destDirRel =
        target.type === 'root'
          ? ''
          : target.type === 'directory'
            ? target.relPath
            : parentRelPath(target.relPath);
      clearTreeMoveUi();
      const paths = collectDroppedPaths(event);
      if (paths.length === 0) return;
      onUploadDrop(destDirRel, paths);
      return;
    }
    if (!onMoveEntry || !hasTreeMoveType(event.dataTransfer.types)) return;
    const payload = peekTreeMove();
    const destDirRel = payload ? resolveTreeMoveDestDir(payload.relPath, target) : null;
    event.preventDefault();
    event.stopPropagation();
    clearTreeMoveUi();
    endTreeMove();
    if (destDirRel !== null) commitTreeMove(destDirRel);
  };

  // ── FileTreeRow 的稳定回调(memo 生效的前提)───────────────────────────────
  // 回调签名带上 entry,行侧只做一次内联转发;这里 useCallback 固定引用,内部
  // 依赖(读 props 的判定函数 / 拖拽分流)经 latest-ref 取当前渲染的版本。
  const hasContextActionsRef = useRef(hasContextActions);
  hasContextActionsRef.current = hasContextActions;
  const applyTreeMoveOverRef = useRef(applyTreeMoveOver);
  applyTreeMoveOverRef.current = applyTreeMoveOver;
  const handleTreeDropRef = useRef(handleTreeDrop);
  handleTreeDropRef.current = handleTreeDrop;

  const handleRowContextMenu = useCallback((entry: DirEntry, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!hasContextActionsRef.current(entry)) return;
    setMenu({ kind: 'entry', pos: { x: e.clientX, y: e.clientY }, entry });
  }, []);

  const handleRowDragStart = useCallback(
    (entry: DirEntry) => {
      if (!onMoveEntry) return;
      beginTreeMove({
        relPath: entry.relPath,
        name: entry.name,
        type: entry.type,
      });
      setDraggingRel(entry.relPath);
      setDropTargetRel(null);
    },
    [onMoveEntry],
  );

  const handleRowDragEnd = useCallback(() => {
    clearTreeMoveUi();
    endTreeMove();
  }, []);

  const handleRowDragOver = useCallback((entry: DirEntry, event: DragEvent<HTMLDivElement>) => {
    applyTreeMoveOverRef.current(
      event,
      { type: entry.type, relPath: entry.relPath },
      entry.type === 'directory' ? entry.relPath : undefined,
    );
  }, []);

  const handleRowDrop = useCallback((entry: DirEntry, event: DragEvent<HTMLDivElement>) => {
    handleTreeDropRef.current(event, { type: entry.type, relPath: entry.relPath });
  }, []);

  if (tree.initialLoading) {
    // 本地首个 listDir <50ms,门控内保持空白(规则 7);远程慢通道超过阈值
    // 后浮现 spinner + 提示,避免长空白被读成"项目是空的 / 坏了"。
    // 必须在全部 hook 之后:首渲染 initialLoading=true 提前返回,数据到达后
    // 第二次渲染会继续往下走到新增 hook,早返回放在 hook 中间会让两次渲染的
    // hook 数不同,React 直接抛 "Rendered more hooks than during the previous
    // render"。
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-2">
        {showInitialSpinner && (
          <>
            <Spinner size={16} className="text-[var(--cmd-palette-item-meta)]" />
            <span className="text-12 text-[var(--cmd-palette-item-meta)]">
              {t('ccAgent.workdirBrowse.treeLoading')}
            </span>
          </>
        )}
      </div>
    );
  }

  return (
    // 横向溢出契约:行宽由内容决定(行 min-w-max:深层缩进 + 完整文件名/输入框),
    // 容器显式 overflow-auto 承接横向滚动;tree-hscroll 让横条常显(见 globals.css)——
    // 横向溢出没有"被截断"的视觉线索,thumb 默认透明时会被当成"没有滚动条"。
    <div
      ref={containerRef}
      className={cn(
        'tree-hscroll flex h-full w-full flex-col gap-px overflow-auto py-2',
        dropTargetRel === '' && 'rounded-md ring-1 ring-inset ring-[var(--focus-ring)]',
      )}
      onDragOver={(event) => {
        applyTreeMoveOver(event, { type: 'root' });
      }}
      onDrop={(event) => {
        handleTreeDrop(event, { type: 'root' });
      }}
      onDragLeave={(event) => {
        const next = event.relatedTarget;
        if (next instanceof Node && event.currentTarget.contains(next)) return;
        setDropTargetRel(null);
        clearHoverExpandTimer();
      }}
    >
      <RootTreeRow
        name={rootName}
        expanded={rootExpanded}
        dropTarget={dropTargetRel === ''}
        onToggle={() => setRootExpanded((value) => !value)}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          if (!(onNewFile || onNewFolder || onUploadFiles || onUploadFolder || onDownload)) return;
          setMenu({ kind: 'root', pos: { x: event.clientX, y: event.clientY } });
        }}
        onTreeDragOver={(event) => applyTreeMoveOver(event, { type: 'root' })}
        onTreeDrop={(event) => handleTreeDrop(event, { type: 'root' })}
      />
      {rootExpanded &&
        rows.map((row) => {
          if (row.kind === 'pending') {
            return (
              <PendingInputRow
                // key 加 parentRel,避免在不同父目录间复用同一 input 的 value 残留。
                key={`__pending__:${row.pending.parentRel}:${row.pending.kind}`}
                pending={row.pending}
                depth={row.depth}
                onSubmit={onPendingSubmit}
                onCancel={onPendingCancel}
              />
            );
          }
          const { entry, depth } = row;
          if (renamingPath === entry.relPath) {
            // 命中 renaming 态:同位置渲染一个 inline input,与新建行复用 PendingInputRow,
            // 但 prefill 当前 name + 文件类型选区策略走 RenamingInputRow 的逻辑。
            return (
              <RenamingInputRow
                key={`__rename__:${entry.relPath}`}
                entry={entry}
                depth={depth}
                onSubmit={onRenameSubmit}
                onCancel={onRenameCancel}
              />
            );
          }
          const ownKind = resolveRowGitKind(entry.relPath, gitStatusByPath, gitIgnoredPathSet);
          const folderKind = entry.type === 'directory' ? gitFolderKinds?.get(entry.relPath) : undefined;
          return (
            <FileTreeRow
              key={entry.relPath}
              entry={entry}
              depth={depth}
              selected={entry.type === 'file' && entry.relPath === selectedPath}
              expanded={tree.expanded.has(entry.relPath)}
              loading={tree.loadingPaths.has(entry.relPath)}
              dragging={draggingRel === entry.relPath}
              dropTarget={entry.type === 'directory' && dropTargetRel === entry.relPath}
              enableTreeMove={Boolean(onMoveEntry)}
              gitKind={ownKind}
              gitFolderKind={ownKind && ownKind !== 'ignored' ? undefined : folderKind}
              onToggleFolder={tree.toggleFolder}
              onSelectFile={onSelectFile}
              onPreviewImage={onPreviewImage}
              onContextMenu={handleRowContextMenu}
              onTreeDragStart={handleRowDragStart}
              onTreeDragEnd={handleRowDragEnd}
              onTreeDragOver={handleRowDragOver}
              onTreeDrop={handleRowDrop}
            />
          );
        })}
      {rootExpanded && rows.length === 0 && (
        <div className="shrink-0 py-2 pr-4 pl-10 text-12 text-[var(--cmd-palette-item-meta)]">
          {t(
            gitChangesOnly
              ? 'ccAgent.workdirBrowse.treeEmptyChanges'
              : 'ccAgent.workdirBrowse.treeEmpty',
          )}
        </div>
      )}

      {/* 虚拟 trigger 右键菜单 —— 与 ProjectNode 同款做法:点中位置插一个
          width/height=0 的占位元素当 anchor,DropdownMenu 沿 align="start"
          展开,Radix 自动处理边界翻转 / 焦点循环 / Esc 关闭 / outside-click。 */}
      <DropdownMenu
        open={menu !== null}
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        <DropdownMenuTrigger asChild>
          <span
            aria-hidden
            style={{
              position: 'fixed',
              left: menu?.pos.x ?? 0,
              top: menu?.pos.y ?? 0,
              width: 0,
              height: 0,
              pointerEvents: 'none',
            }}
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          sideOffset={2}
          className={cn(
            'rounded-xl p-0.5 overflow-hidden',
            'bg-[var(--cmd-palette-bg)]',
            'border border-[var(--cmd-palette-border)]',
            'shadow-[var(--shadow-menu)]',
          )}
        >
          {(isRootMenu || isFolderMenu) && menu ? (
            <>
              {onNewFile && (
                <DropdownMenuItem
                  onClick={() => {
                    const parent = isRootMenu ? '' : (menuEntry?.relPath ?? '');
                    close();
                    onNewFile(parent);
                  }}
                  className="h-7 px-2.5 rounded-md text-13 leading-none text-[var(--msg-assistant-text)] focus:bg-[var(--cmd-palette-item-hover)]"
                >
                  <FilePlus className="mr-2 h-3.5 w-3.5 shrink-0" />
                  <span className="relative top-px">
                    {t('ccAgent.workdirBrowse.treeMenu.newFile')}
                  </span>
                </DropdownMenuItem>
              )}
              {onNewFolder && (
                <DropdownMenuItem
                  onClick={() => {
                    const parent = isRootMenu ? '' : (menuEntry?.relPath ?? '');
                    close();
                    onNewFolder(parent);
                  }}
                  className="h-7 px-2.5 rounded-md text-13 leading-none text-[var(--msg-assistant-text)] focus:bg-[var(--cmd-palette-item-hover)]"
                >
                  <FolderPlus className="mr-2 h-3.5 w-3.5 shrink-0" />
                  <span className="relative top-px">
                    {t('ccAgent.workdirBrowse.treeMenu.newFolder')}
                  </span>
                </DropdownMenuItem>
              )}
              {onUploadFiles && (
                <DropdownMenuItem
                  onClick={() => {
                    const parent = isRootMenu ? '' : (menuEntry?.relPath ?? '');
                    close();
                    onUploadFiles(parent);
                  }}
                  className="h-7 px-2.5 rounded-md text-13 leading-none text-[var(--msg-assistant-text)] focus:bg-[var(--cmd-palette-item-hover)]"
                >
                  <Upload className="mr-2 h-3.5 w-3.5 shrink-0" />
                  <span className="relative top-px">
                    {t('ccAgent.workdirBrowse.treeMenu.uploadFiles', {
                      defaultValue: 'Upload Files',
                    })}
                  </span>
                </DropdownMenuItem>
              )}
              {onUploadFolder && (
                <DropdownMenuItem
                  onClick={() => {
                    const parent = isRootMenu ? '' : (menuEntry?.relPath ?? '');
                    close();
                    onUploadFolder(parent);
                  }}
                  className="h-7 px-2.5 rounded-md text-13 leading-none text-[var(--msg-assistant-text)] focus:bg-[var(--cmd-palette-item-hover)]"
                >
                  <FolderPlus className="mr-2 h-3.5 w-3.5 shrink-0" />
                  <span className="relative top-px">
                    {t('ccAgent.workdirBrowse.treeMenu.uploadFolder', {
                      defaultValue: 'Upload Folder',
                    })}
                  </span>
                </DropdownMenuItem>
              )}
              {onDownload && (
                <DropdownMenuItem
                  onClick={() => {
                    const relPath = isRootMenu ? '' : (menuEntry?.relPath ?? '');
                    close();
                    onDownload(relPath);
                  }}
                  className="h-7 px-2.5 rounded-md text-13 leading-none text-[var(--msg-assistant-text)] focus:bg-[var(--cmd-palette-item-hover)]"
                >
                  <Download className="mr-2 h-3.5 w-3.5 shrink-0" />
                  <span className="relative top-px">
                    {t('ccAgent.workdirBrowse.treeMenu.download', { defaultValue: 'Download' })}
                  </span>
                </DropdownMenuItem>
              )}
              {!isRootMenu && onRename && menuEntry && (
                <DropdownMenuItem
                  onClick={() => {
                    const entry = menuEntry;
                    close();
                    onRename(entry);
                  }}
                  className="h-7 px-2.5 rounded-md text-13 leading-none text-[var(--msg-assistant-text)] focus:bg-[var(--cmd-palette-item-hover)]"
                >
                  <Pencil className="mr-2 h-3.5 w-3.5 shrink-0" />
                  <span className="relative top-px">
                    {t('ccAgent.workdirBrowse.treeMenu.rename')}
                  </span>
                </DropdownMenuItem>
              )}
              {!isRootMenu && onDeleteFile && menuEntry && (
                <DropdownMenuItem
                  onClick={() => {
                    const entry = menuEntry;
                    close();
                    onDeleteFile(entry);
                  }}
                  className="h-7 px-2.5 rounded-md text-13 leading-none text-red-500 dark:text-red-400 focus:bg-red-50 dark:focus:bg-red-500/10"
                >
                  <Trash2 className="mr-2 h-3.5 w-3.5 shrink-0" />
                  <span className="relative top-px">
                    {t('ccAgent.workdirBrowse.treeMenu.deleteFile')}
                  </span>
                </DropdownMenuItem>
              )}
              {/* remote 会话不传 onRevealInFolder(文件在远端,本机文件管理器
                  打不开),菜单项整个隐藏而不是点了没反应。 */}
              {!isRootMenu && onRevealInFolder && menuEntry && (
                <DropdownMenuItem
                  onClick={() => {
                    const entry = menuEntry;
                    close();
                    onRevealInFolder(entry);
                  }}
                  className="h-7 px-2.5 rounded-md text-13 leading-none text-[var(--msg-assistant-text)] focus:bg-[var(--cmd-palette-item-hover)]"
                >
                  <FolderOpen className="mr-2 h-3.5 w-3.5 shrink-0" />
                  <span className="relative top-px">
                    {t('ccAgent.workdirBrowse.treeMenu.showInFolder')}
                  </span>
                </DropdownMenuItem>
              )}
            </>
          ) : menuEntry ? (
            <>
              {onOpenInFileBrowser && (
                <DropdownMenuItem
                  onClick={() => {
                    const entry = menuEntry;
                    close();
                    onOpenInFileBrowser(entry);
                  }}
                  className="h-7 px-2.5 rounded-md text-13 leading-none text-[var(--msg-assistant-text)] focus:bg-[var(--cmd-palette-item-hover)]"
                >
                  <FolderTree className="mr-2 h-3.5 w-3.5 shrink-0" />
                  <span className="relative top-px">
                    {t('ccAgent.workdirBrowse.treeMenu.openInFileBrowser')}
                  </span>
                </DropdownMenuItem>
              )}
              {canOpenEntryInSidebarBrowser(menuEntry) && (
                <DropdownMenuItem
                  onClick={() => {
                    const entry = menuEntry;
                    close();
                    onOpenInSidebarBrowser?.(entry);
                  }}
                  className="h-7 px-2.5 rounded-md text-13 leading-none text-[var(--msg-assistant-text)] focus:bg-[var(--cmd-palette-item-hover)]"
                >
                  <PanelRight className="mr-2 h-3.5 w-3.5 shrink-0" />
                  <span className="relative top-px">
                    {t('chat.markdownRenderer.openInSidebarBrowser')}
                  </span>
                </DropdownMenuItem>
              )}
              {onCopyFilePath && (
                <DropdownMenuItem
                  onClick={() => {
                    const entry = menuEntry;
                    close();
                    onCopyFilePath(entry);
                  }}
                  className="h-7 px-2.5 rounded-md text-13 leading-none text-[var(--msg-assistant-text)] focus:bg-[var(--cmd-palette-item-hover)]"
                >
                  <Clipboard className="mr-2 h-3.5 w-3.5 shrink-0" />
                  <span className="relative top-px">
                    {t('ccAgent.workdirBrowse.treeMenu.copyFilePath')}
                  </span>
                </DropdownMenuItem>
              )}
              {onCopyRelativePath && (
                <DropdownMenuItem
                  onClick={() => {
                    const entry = menuEntry;
                    close();
                    onCopyRelativePath(entry);
                  }}
                  className="h-7 px-2.5 rounded-md text-13 leading-none text-[var(--msg-assistant-text)] focus:bg-[var(--cmd-palette-item-hover)]"
                >
                  <ClipboardCopy className="mr-2 h-3.5 w-3.5 shrink-0" />
                  <span className="relative top-px">
                    {t('ccAgent.workdirBrowse.treeMenu.copyRelativePath')}
                  </span>
                </DropdownMenuItem>
              )}
              {onDownload && (
                <DropdownMenuItem
                  onClick={() => {
                    const relPath = isRootMenu ? '' : (menuEntry?.relPath ?? '');
                    close();
                    onDownload(relPath);
                  }}
                  className="h-7 px-2.5 rounded-md text-13 leading-none text-[var(--msg-assistant-text)] focus:bg-[var(--cmd-palette-item-hover)]"
                >
                  <Download className="mr-2 h-3.5 w-3.5 shrink-0" />
                  <span className="relative top-px">
                    {t('ccAgent.workdirBrowse.treeMenu.download', { defaultValue: 'Download' })}
                  </span>
                </DropdownMenuItem>
              )}
              {!isRootMenu && onRename && menuEntry && (
                <DropdownMenuItem
                  onClick={() => {
                    const entry = menuEntry;
                    close();
                    onRename(entry);
                  }}
                  className="h-7 px-2.5 rounded-md text-13 leading-none text-[var(--msg-assistant-text)] focus:bg-[var(--cmd-palette-item-hover)]"
                >
                  <Pencil className="mr-2 h-3.5 w-3.5 shrink-0" />
                  <span className="relative top-px">
                    {t('ccAgent.workdirBrowse.treeMenu.rename')}
                  </span>
                </DropdownMenuItem>
              )}
              {/* remote 会话不传 onRevealInFolder(文件在远端,本机文件管理器
                  打不开),菜单项整个隐藏而不是点了没反应。 */}
              {!isRootMenu && onRevealInFolder && menuEntry && (
                <DropdownMenuItem
                  onClick={() => {
                    const entry = menuEntry;
                    close();
                    onRevealInFolder(entry);
                  }}
                  className="h-7 px-2.5 rounded-md text-13 leading-none text-[var(--msg-assistant-text)] focus:bg-[var(--cmd-palette-item-hover)]"
                >
                  <FolderOpen className="mr-2 h-3.5 w-3.5 shrink-0" />
                  <span className="relative top-px">
                    {t('ccAgent.workdirBrowse.treeMenu.showInFolder')}
                  </span>
                </DropdownMenuItem>
              )}
              {canOpenEntryInBrowser(menuEntry) && (
                <DropdownMenuItem
                  onClick={() => {
                    const entry = menuEntry;
                    close();
                    onOpenInBrowser?.(entry);
                  }}
                  className="h-7 px-2.5 rounded-md text-13 leading-none text-[var(--msg-assistant-text)] focus:bg-[var(--cmd-palette-item-hover)]"
                >
                  <Globe className="mr-2 h-3.5 w-3.5 shrink-0" />
                  <span className="relative top-px">
                    {t('chat.markdownRenderer.openInBrowser')}
                  </span>
                </DropdownMenuItem>
              )}
              {!isRootMenu && onDeleteFile && menuEntry && (
                <DropdownMenuItem
                  onClick={() => {
                    const entry = menuEntry;
                    close();
                    onDeleteFile(entry);
                  }}
                  className="h-7 px-2.5 rounded-md text-13 leading-none text-red-500 dark:text-red-400 focus:bg-red-50 dark:focus:bg-red-500/10"
                >
                  <Trash2 className="mr-2 h-3.5 w-3.5 shrink-0" />
                  <span className="relative top-px">
                    {t('ccAgent.workdirBrowse.treeMenu.deleteFile')}
                  </span>
                </DropdownMenuItem>
              )}
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
});

interface RootTreeRowProps {
  name: string;
  expanded: boolean;
  dropTarget: boolean;
  onToggle: () => void;
  onContextMenu: (event: React.MouseEvent) => void;
  onTreeDragOver: (event: DragEvent<HTMLDivElement>) => void;
  onTreeDrop: (event: DragEvent<HTMLDivElement>) => void;
}

function RootTreeRow({
  name,
  expanded,
  dropTarget,
  onToggle,
  onContextMenu,
  onTreeDragOver,
  onTreeDrop,
}: RootTreeRowProps) {
  const Chev = expanded ? ChevronDown : ChevronRight;
  const Icon = expanded ? FolderOpen : Folder;

  return (
    <div
      data-tree-root
      onClick={onToggle}
      onContextMenu={onContextMenu}
      onDragOver={onTreeDragOver}
      onDrop={onTreeDrop}
      className={cn(
        'flex h-7 w-full shrink-0 cursor-pointer items-center rounded-md pr-2 text-13 text-foreground transition-colors',
        dropTarget
          ? 'bg-sidebar-item-active ring-1 ring-inset ring-[var(--focus-ring)]'
          : 'hover:bg-sidebar-item-hover',
      )}
    >
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          onToggle();
        }}
        aria-expanded={expanded}
        className="flex h-full min-w-0 flex-1 items-center gap-1.5 bg-transparent p-0 pl-2 text-left text-inherit focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]"
      >
        <Chev size={12} strokeWidth={2} className="shrink-0 text-[var(--cmd-palette-item-meta)]" />
        <Icon
          size={14}
          strokeWidth={1.75}
          className="shrink-0 text-[var(--cmd-palette-item-meta)]"
        />
        <span className="min-w-0 flex-1 truncate font-medium">{name}</span>
      </button>
    </div>
  );
}

interface FileTreeRowProps {
  entry: DirEntry;
  depth: number;
  selected: boolean;
  expanded: boolean;
  /** 该目录正在懒加载子项(listDir in-flight)。延迟门控后 chevron 原位转圈。 */
  loading?: boolean;
  dragging?: boolean;
  dropTarget?: boolean;
  enableTreeMove?: boolean;
  onToggleFolder: (relPath: string) => void;
  onSelectFile: (relPath: string) => void;
  onPreviewImage?: (entry: DirEntry) => void;
  /** 稳定回调:父层 useCallback + latest-ref,行把自己带进去,props 引用不随渲染漂移。 */
  onContextMenu: (entry: DirEntry, e: React.MouseEvent) => void;
  onTreeDragStart?: (entry: DirEntry) => void;
  onTreeDragEnd?: (entry: DirEntry) => void;
  onTreeDragOver?: (entry: DirEntry, event: DragEvent<HTMLDivElement>) => void;
  onTreeDrop?: (entry: DirEntry, event: DragEvent<HTMLDivElement>) => void;
  gitKind?: GitDecorationKind | 'ignored';
  /** Folder-only: descendant dirty, row itself has no porcelain entry. */
  gitFolderKind?: GitDecorationKind;
}

/**
 * memo(FileTreeRow) 的 render-seq 探针:函数体每执行一次 +1,写进行 DOM。
 * 仅供测试断言「父组件重渲但 props 未变的行不再执行」;视觉与行为无影响。
 */
let FILE_TREE_ROW_RENDER_SEQ = 0;

/**
 * E6:行组件 memo 化。git 状态刷新 / 父组件任意 setState 重渲时,props 未变的
 * 行整行跳过 render(装饰数据经共享 store 结构等价去重,引用稳定,下游
 * flattenTree 与行 props 才能真正不动)。
 */
const FileTreeRow = memo(function FileTreeRow({
  entry,
  depth,
  selected,
  expanded,
  loading = false,
  dragging = false,
  dropTarget = false,
  enableTreeMove = false,
  onToggleFolder,
  onSelectFile,
  onPreviewImage,
  onContextMenu,
  onTreeDragStart,
  onTreeDragEnd,
  onTreeDragOver,
  onTreeDrop,
  gitKind,
  gitFolderKind,
}: FileTreeRowProps) {
  FILE_TREE_ROW_RENDER_SEQ += 1;
  const renderSeq = FILE_TREE_ROW_RENDER_SEQ;
  const { t } = useTranslation();
  const isFolder = entry.type === 'directory';
  const canPreviewImage =
    !isFolder && Boolean(onPreviewImage) && isLightboxImagePath(entry.relPath);
  // 展开慢时 chevron 原位换 spinner(同尺寸,行几何零变化);门控见 useDelayedFlag。
  const showLoadingChevron = useDelayedFlag(loading && isFolder);
  const Chev = expanded ? ChevronDown : ChevronRight;
  const Icon = isFolder ? pickFolderIcon(expanded) : pickFileIcon(entry.name);

  // Indent: 16 px per depth + 8 px base padding.
  const paddingLeft = depth * 16 + 8;
  const rowStyle = {
    WebkitUserDrag: 'element',
  } as CSSProperties & {
    WebkitUserDrag: 'element';
  };

  const handleClick = () => {
    if (isFolder) onToggleFolder(entry.relPath);
    else onSelectFile(entry.relPath);
  };

  const handleDragStart = (e: DragEvent<HTMLDivElement>) => {
    e.dataTransfer.effectAllowed = enableTreeMove ? 'copyMove' : 'copy';
    e.dataTransfer.setData(
      COMPOSER_MENTION_MIME,
      encodeComposerMentionPayload({
        type: isFolder ? 'directory' : 'file',
        relPath: entry.relPath,
        name: entry.name,
      }),
    );
    if (enableTreeMove) {
      e.dataTransfer.setData(
        TREE_MOVE_MIME,
        encodeTreeMovePayload({
          type: isFolder ? 'directory' : 'file',
          relPath: entry.relPath,
          name: entry.name,
        }),
      );
      onTreeDragStart?.(entry);
    }
    // Firefox requires at least one text payload to keep the drag alive.
    e.dataTransfer.setData('text/plain', entry.relPath);
  };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: 行内主按钮承载键盘语义；外层 click 只补回 padding 死区，眼睛按钮会阻止冒泡。
    <div
      draggable
      onClick={handleClick}
      onContextMenu={(e) => onContextMenu(entry, e)}
      onDragStart={handleDragStart}
      onDragEnd={() => {
        if (enableTreeMove) onTreeDragEnd?.(entry);
      }}
      onDragOver={onTreeDragOver ? (e) => onTreeDragOver(entry, e) : undefined}
      onDrop={onTreeDrop ? (e) => onTreeDrop(entry, e) : undefined}
      style={rowStyle}
      // data-relpath:让 FileTreeView 的 imperative scrollToPath 能 querySelector
      // 找到这一行 scrollIntoView(筛选选中 / 跳转命中场景)。文件 + 文件夹都打,
      // 未来要"展开到某个文件夹"也能直接复用。
      data-relpath={entry.relPath}
      data-git-kind={gitKind}
      data-row-render-seq={String(renderSeq)}
      className={cn(
        // min-w-max:行宽由内容决定(缩进 + 完整名字),深层级/长名字撑出横向滚动区,
        // 而不是把名字 truncate 到 0 宽;内容比容器窄时 w-full 仍撑满整行。
        'group/file-row flex h-7 w-full min-w-max shrink-0 items-center rounded-md pr-2',
        'cursor-pointer text-13 transition-colors',
        dragging && 'opacity-50',
        dropTarget && 'bg-sidebar-item-active ring-1 ring-inset ring-[var(--focus-ring)]',
        selected
          ? 'bg-sidebar-item-active font-medium text-sidebar-item-active-foreground'
          : 'text-foreground hover:bg-sidebar-item-hover',
      )}
    >
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          handleClick();
        }}
        style={{ paddingLeft }}
        className="flex h-full min-w-0 flex-1 items-center gap-1.5 bg-transparent p-0 text-left text-inherit focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]"
      >
        {isFolder ? (
          showLoadingChevron ? (
            <Spinner size={12} strokeWidth={2} className="text-[var(--cmd-palette-item-meta)]" />
          ) : (
            <Chev
              size={12}
              strokeWidth={2}
              className="shrink-0 text-[var(--cmd-palette-item-meta)]"
            />
          )
        ) : (
          // Phantom 12 px slot so file icons line up with folder icons at the
          // same depth. Same trick as VSCode.
          <span aria-hidden className="inline-block w-3 shrink-0" />
        )}
        {/* ZCode 行为:图标不因 git 状态变色,只有文件名着色 */}
        <Icon
          size={14}
          strokeWidth={1.75}
          className={cn(
            'shrink-0',
            selected
              ? 'text-sidebar-item-active-foreground'
              : 'text-[var(--cmd-palette-item-meta)]',
          )}
        />
        <span
          className={cn(
            'min-w-0 flex-1 truncate',
            gitKind === 'ignored' && GIT_IGNORED_CLASS,
            gitKind && gitKind !== 'ignored' && GIT_KIND_CLASS[gitKind],
            !gitKind && gitFolderKind && GIT_KIND_CLASS[gitFolderKind],
          )}
        >
          {entry.name}
        </span>
      </button>
      {gitKind && gitKind !== 'ignored' ? (
        <span
          className={cn(
            'ml-auto inline-flex shrink-0 justify-center font-mono font-bold leading-none',
            GIT_KIND_LETTER_CLASS[gitKind],
          )}
          title={t(GIT_KIND_I18N[gitKind])}
          aria-label={t(GIT_KIND_I18N[gitKind])}
        >
          {GIT_KIND_LETTER[gitKind]}
        </span>
      ) : gitFolderKind ? (
        <span
          aria-hidden
          className={cn(
            'ml-auto size-1.5 shrink-0 rounded-full opacity-60',
            GIT_KIND_DOT_CLASS[gitFolderKind],
          )}
        />
      ) : null}
      {canPreviewImage ? (
        <Tip text={t('ccAgent.workdirBrowse.imagePreview.viewLarge')} side="left">
          <button
            type="button"
            aria-label={t('ccAgent.workdirBrowse.imagePreview.viewLarge')}
            onClick={(event) => {
              event.stopPropagation();
              onPreviewImage?.(entry);
            }}
            className={cn(
              'pointer-events-none flex size-5 shrink-0 select-none items-center justify-center rounded-full opacity-0',
              'transition-[color,background-color,opacity] duration-[var(--motion-fast)] active:scale-[0.98]',
              'group-hover/file-row:pointer-events-auto group-hover/file-row:opacity-100',
              'group-focus-within/file-row:pointer-events-auto group-focus-within/file-row:opacity-100',
              'focus-visible:pointer-events-auto focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--focus-ring)]',
              selected
                ? 'text-sidebar-item-active-foreground'
                : 'text-sidebar-action-icon hover:bg-sidebar-item-hover hover:text-foreground',
            )}
          >
            <Eye size={14} strokeWidth={1.75} />
          </button>
        </Tip>
      ) : null}
    </div>
  );
});

interface PendingInputRowProps {
  pending: PendingCreate;
  depth: number;
  onSubmit?: (name: string) => void;
  onCancel?: () => void;
}

/**
 * Inline 输入行 —— 与 FileTreeRow 同款几何/缩进,但中间是 input。
 *
 * 提交语义:
 *   - Enter      → 非空 submit / 空 cancel
 *   - Esc        → cancel
 *   - blur       → 同 Enter (非空 submit / 空 cancel);用 ref 锁防止双提交
 *   - 路径分隔符 / `.` / `..` 在父层校验,这里不做(让 IPC 与父层 toast 处理)
 *
 * commit 状态用 ref 锁:Enter 后立刻 blur 也会触发 onBlur,如果不锁就会调
 * 两次 onSubmit。父层会 setPendingCreate(null) 卸载本组件,但卸载是异步的,
 * 这中间 onBlur 仍会跑一次 —— ref 守住保证 onSubmit 只跑一次。
 */
interface RenamingInputRowProps {
  entry: DirEntry;
  depth: number;
  onSubmit?: (newName: string) => void;
  onCancel?: () => void;
}

/**
 * Inline 重命名行 —— 与 FileTreeRow 同位同款几何,只把 name span 换成 input。
 *
 * 选区策略(VSCode F2 同款):
 *   - 文件:有扩展名时只选 basename(不含 . + ext),方便直接改主名
 *   - 文件夹:全选(没有扩展名概念)
 *   - 没有扩展名的文件(如 README, Dockerfile):全选
 *
 * 提交语义同 PendingInputRow,空 / 与原名一致 → cancel(空算用户后悔,
 * 与原名一致是 no-op,也 cancel 比错误地走 IPC 更省心)。
 */
function RenamingInputRow({ entry, depth, onSubmit, onCancel }: RenamingInputRowProps) {
  const [value, setValue] = useState(entry.name);
  const inputRef = useRef<HTMLInputElement>(null);
  const committedRef = useRef(false);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    if (entry.type === 'file') {
      const dot = entry.name.lastIndexOf('.');
      if (dot > 0) {
        el.setSelectionRange(0, dot);
        return;
      }
    }
    el.select();
  }, [entry.name, entry.type]);

  const isFolder = entry.type === 'directory';
  const Icon = isFolder ? Folder : File;
  const paddingLeft = depth * 16 + 8;

  const commit = () => {
    if (committedRef.current) return;
    committedRef.current = true;
    const trimmed = value.trim();
    if (!trimmed || trimmed === entry.name) {
      onCancel?.();
    } else {
      onSubmit?.(trimmed);
    }
  };

  const cancel = () => {
    if (committedRef.current) return;
    committedRef.current = true;
    onCancel?.();
  };

  const handleKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault();
      commit();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      cancel();
    }
  };

  return (
    <div
      style={{ paddingLeft }}
      className={cn(
        // 同 FileTreeRow:深层重命名输入框不能被缩进挤没,行宽跟随输入框自身宽度。
        'flex h-7 w-full min-w-max shrink-0 items-center gap-1.5 rounded-md pr-2',
        'bg-sidebar-item-active text-sidebar-item-active-foreground',
      )}
    >
      <span aria-hidden className="inline-block w-3 shrink-0" />
      <Icon size={14} strokeWidth={1.75} className="shrink-0 text-[var(--cmd-palette-item-meta)]" />
      <input
        ref={inputRef}
        type="text"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={handleKey}
        onBlur={commit}
        className={cn(
          'min-w-0 flex-1 bg-transparent text-13 leading-none outline-none',
          'border border-[var(--cmd-palette-item-meta)] rounded-sm px-1 py-0.5',
          'text-sidebar-item-active-foreground placeholder:text-[var(--cmd-palette-item-meta)]',
        )}
      />
    </div>
  );
}

function PendingInputRow({ pending, depth, onSubmit, onCancel }: PendingInputRowProps) {
  const [value, setValue] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const committedRef = useRef(false);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const Icon = pending.kind === 'folder' ? Folder : File;
  const paddingLeft = depth * 16 + 8;

  const commit = () => {
    if (committedRef.current) return;
    committedRef.current = true;
    const trimmed = value.trim();
    if (!trimmed) {
      onCancel?.();
    } else {
      onSubmit?.(trimmed);
    }
  };

  const cancel = () => {
    if (committedRef.current) return;
    committedRef.current = true;
    onCancel?.();
  };

  const handleKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault();
      commit();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      cancel();
    }
  };

  return (
    <div
      style={{ paddingLeft }}
      className={cn(
        // 同 FileTreeRow:深层的新建输入框不能被缩进挤没,行宽由输入框自身宽度决定。
        'flex h-7 w-full min-w-max shrink-0 items-center gap-1.5 rounded-md pr-2',
        'bg-sidebar-item-active text-sidebar-item-active-foreground',
      )}
    >
      <span aria-hidden className="inline-block w-3 shrink-0" />
      <Icon size={14} strokeWidth={1.75} className="shrink-0 text-[var(--cmd-palette-item-meta)]" />
      <input
        ref={inputRef}
        type="text"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={handleKey}
        onBlur={commit}
        placeholder={pending.kind === 'folder' ? 'new-folder' : 'untitled'}
        className={cn(
          'min-w-0 flex-1 bg-transparent text-13 leading-none outline-none',
          'border border-[var(--cmd-palette-item-meta)] rounded-sm px-1 py-0.5',
          'text-sidebar-item-active-foreground placeholder:text-[var(--cmd-palette-item-meta)]',
        )}
      />
    </div>
  );
}
