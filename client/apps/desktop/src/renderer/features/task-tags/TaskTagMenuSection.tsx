/**
 * TaskTagMenuSection — 会话右键菜单里的「标签」区。
 * ---------------------------------------------------------------------------
 * 一组标签快捷按钮(点一下就打/摘,不需要打开编辑器) + 「更多标签」打开的编辑器
 * (新建 / 改名 / 删除标签目录)。标签只存本机 profile 数据库,不同步 Server,
 * 任何来源(desktop / IM / 自动化)的会话都能打。
 */
import { useState } from 'react';
import { Check, Plus, Tags, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';
import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import type { TaskTag } from '@cindy/maker-shared/task-tags';
import { useTaskTagCatalog } from './useTaskTagCatalog';
import { taskTagDisplayName } from './taskTagDisplay';
import { toast } from '@/lib/toast';
import { MENU_ITEM_CLASS, MENU_SEPARATOR_CLASS } from '../cc-agent/sidebar/menuStyles';

function TagSwatch({ tag, className }: { tag: TaskTag; className?: string }) {
  return (
    <span
      className={cn(
        'size-[10px] shrink-0 rounded-full',
        tag.color === 'white' && 'shadow-[inset_0_0_0_1px_var(--task-tag-white-check)]',
        className,
      )}
      style={{ backgroundColor: `var(--task-tag-${tag.color})` }}
    />
  );
}

/**
 * 一组打标签按钮,role=group 与可访问名「标签」;每个标签是 aria-pressed 的
 * toggle 按钮,点一下调 attach/detach(写库后主进程经 sessions:patched 广播,
 * sessionsStore 就地更新行上的标签,这里不另做乐观更新)。末尾「更多标签」
 * 关掉菜单并请调用方在原位打开编辑器(编辑器不能挂在菜单里:菜单一关它就跟着卸载)。
 */
export function TaskTagMenuSection({
  sessionId,
  sessionTags,
  onOpenEditor,
}: {
  sessionId: string;
  sessionTags: readonly TaskTag[] | undefined;
  onOpenEditor: () => void;
}) {
  const { t } = useTranslation();
  const { tags: catalog } = useTaskTagCatalog();
  const attachedIds = new Set((sessionTags ?? []).map((tag) => tag.id));

  const toggle = async (tag: TaskTag) => {
    const execute = window.electronAPI?.localDb?.taskTags?.execute;
    if (!execute) return;
    try {
      await execute({
        action: attachedIds.has(tag.id) ? 'detach' : 'attach',
        tagIds: [tag.id],
        sessionIds: [sessionId],
      });
    } catch {
      toast.error(t('taskTags.failed'));
    }
  };

  return (
    <>
      {catalog.length > 0 && (
        <div role="group" aria-label={t('taskTags.title')} className="flex flex-wrap items-center gap-1 px-2 py-1">
          {catalog.map((tag) => {
            const attached = attachedIds.has(tag.id);
            return (
              <button
                key={tag.id}
                type="button"
                aria-label={taskTagDisplayName(tag, t)}
                aria-pressed={attached}
                title={taskTagDisplayName(tag, t)}
                onClick={() => void toggle(tag)}
                className={cn(
                  'flex h-6 max-w-[120px] items-center gap-1 rounded-full border px-2 text-xs',
                  'focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                  attached
                    ? 'border-[var(--focus-ring)] bg-sidebar-item-hover'
                    : 'border-transparent hover:bg-sidebar-item-hover',
                )}
              >
                <TagSwatch tag={tag} />
                <span className="truncate">{taskTagDisplayName(tag, t)}</span>
                {attached && <Check size={12} className="shrink-0" />}
              </button>
            );
          })}
        </div>
      )}
      <DropdownMenuItem onSelect={onOpenEditor} className={MENU_ITEM_CLASS}>
        <Tags size={14} className="shrink-0 text-[var(--sidebar-list-muted)]" />
        <span className="truncate">{t('taskTags.more')}</span>
      </DropdownMenuItem>
    </>
  );
}

const TASK_TAG_COLOR_ORDER = [
  'red', 'orange', 'yellow', 'green', 'blue', 'purple', 'gray',
  'pink', 'coral', 'teal', 'indigo', 'white',
] as const;

/**
 * 编辑器弹层:锚在右键菜单原来的位置(fixed 坐标),内容是 TaskTagEditor,
 * 新建的标签自动打到当前会话。
 */
export function TaskTagEditorPopover({
  sessionId,
  anchor,
  onClose,
}: {
  sessionId: string;
  anchor: { x: number; y: number } | null;
  onClose: () => void;
}) {
  return (
    <Popover
      open={anchor !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <PopoverAnchor asChild>
        <span
          aria-hidden
          style={{
            position: 'fixed',
            left: anchor?.x ?? 0,
            top: anchor?.y ?? 0,
            width: 0,
            height: 0,
            pointerEvents: 'none',
          }}
        />
      </PopoverAnchor>
      <PopoverContent
        side="right"
        align="start"
        sideOffset={4}
        className="w-[260px] p-2"
        // 右键菜单关闭时会把焦点还给它的隐形 trigger,不能因此把刚打开的编辑器关掉;
        // 点弹层外面照常关闭。
        onFocusOutside={(e) => e.preventDefault()}
        // 弹层挂在会话行的 React 子树里:点击 / 按键不能冒泡成行点击(切换任务)。
        onClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
        onContextMenu={(e) => e.stopPropagation()}
      >
        <TaskTagEditor autoAttachSessionId={sessionId} onDone={onClose} />
      </PopoverContent>
    </Popover>
  );
}

/** 标签目录编辑器:列出全部标签,支持改名与删除;底部「添加标签」新建。 */
export function TaskTagEditor({
  onDone,
  initialCreate = false,
  autoAttachSessionId,
}: {
  onDone: () => void;
  initialCreate?: boolean;
  /** 从会话右键菜单打开编辑器时传入:新建的标签自动打到这个会话上。 */
  autoAttachSessionId?: string;
}) {
  const { t } = useTranslation();
  const { tags: catalog, refresh } = useTaskTagCatalog();
  const { confirm } = useConfirmDialog();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState('');
  const [creating, setCreating] = useState(initialCreate);
  const [newName, setNewName] = useState('');
  const [newColor, setNewColor] = useState<(typeof TASK_TAG_COLOR_ORDER)[number]>('red');

  const execute = () => window.electronAPI?.localDb?.taskTags?.execute;

  const startEdit = (tag: TaskTag) => {
    setEditingId(tag.id);
    setEditingName(taskTagDisplayName(tag, t));
  };
  /** 失败统一 toast;已有同名、版本冲突给专门提示。 */
  const report = (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('[ALREADY_EXISTS]')) toast.error(t('taskTags.alreadyExists'));
    else if (message.includes('[CONFLICT]')) toast.error(t('taskTags.conflict'));
    else toast.error(t('taskTags.failed'));
  };

  const saveEdit = async (tag: TaskTag) => {
    const name = editingName.trim();
    setEditingId(null);
    if (!name || name === taskTagDisplayName(tag, t)) return;
    const run = execute();
    if (!run) return;
    try {
      await run({ action: 'update', tagId: tag.id, revision: tag.revision, name, nameCustomized: true });
    } catch (error) {
      report(error);
    }
    await refresh();
  };

  const deleteTag = async (tag: TaskTag) => {
    const run = execute();
    if (!run) return;
    setEditingId(null);
    try {
      const preview = await run({ action: 'previewDelete', tagId: tag.id });
      if (!preview.deletion) return;
      const ok = await confirm({
        title: t('taskTags.delete'),
        description: t('taskTags.deleteConfirm', {
          count: preview.deletion.count,
          name: taskTagDisplayName(tag, t),
        }),
        confirmText: t('taskTags.delete'),
        cancelText: t('taskTags.cancel'),
      });
      if (!ok) return;
      await run({
        action: 'delete',
        tagId: tag.id,
        revision: preview.deletion.revision,
        expectedCount: preview.deletion.count,
      });
    } catch (error) {
      report(error);
    }
    await refresh();
  };

  const createTag = async () => {
    const name = newName.trim();
    if (!name) return;
    const run = execute();
    if (!run) return;
    try {
      const before = new Set(catalog.map((tag) => tag.id));
      const created = await run({ action: 'create', name, color: newColor });
      const newTag = created.tags.find((tag) => !before.has(tag.id) && tag.name === name);
      if (newTag && autoAttachSessionId) {
        await run({ action: 'attach', tagIds: [newTag.id], sessionIds: [autoAttachSessionId] });
      }
    } catch (error) {
      report(error);
      return;
    }
    setNewName('');
    setCreating(false);
    await refresh();
  };

  return (
    <div className="flex flex-col gap-1">
      <div className="max-h-[280px] overflow-y-auto">
        {catalog.map((tag) => (
          <div key={tag.id} className="flex items-center gap-1.5 rounded-md px-1.5 py-1 hover:bg-sidebar-item-hover">
            <TagSwatch tag={tag} />
            {editingId === tag.id ? (
              <>
                <input
                  autoFocus
                  aria-label={t('taskTags.name')}
                  value={editingName}
                  onChange={(e) => setEditingName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void saveEdit(tag);
                    if (e.key === 'Escape') setEditingId(null);
                  }}
                  onBlur={() => void saveEdit(tag)}
                  maxLength={80}
                  className="min-w-0 flex-1 rounded border border-[var(--cmd-palette-border)] bg-transparent px-1 text-xs outline-none"
                />
                <button
                  type="button"
                  aria-label={t('taskTags.delete')}
                  title={t('taskTags.delete')}
                  // 先于输入框 blur 拦下,否则 blur 收起编辑态会把按钮卸载、点击落空。
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => void deleteTag(tag)}
                  className="flex size-5 shrink-0 items-center justify-center rounded text-[var(--sidebar-list-muted)] hover:text-foreground"
                >
                  <Trash2 size={12} />
                </button>
              </>
            ) : (
              <button
                type="button"
                aria-label={t('taskTags.editLabel', { name: taskTagDisplayName(tag, t) })}
                onClick={() => startEdit(tag)}
                className="min-w-0 flex-1 truncate text-left text-xs"
              >
                {taskTagDisplayName(tag, t)}
              </button>
            )}
          </div>
        ))}
      </div>
      <div className={MENU_SEPARATOR_CLASS} />
      {creating ? (
        <div className="flex flex-col gap-1.5 px-1 py-1">
          <input
            autoFocus
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void createTag();
              if (e.key === 'Escape') setCreating(false);
            }}
            aria-label={t('taskTags.name')}
            placeholder={t('taskTags.name')}
            maxLength={80}
            className="rounded border border-[var(--cmd-palette-border)] bg-transparent px-1.5 py-1 text-xs outline-none"
          />
          <div className="flex flex-wrap gap-1">
            {TASK_TAG_COLOR_ORDER.map((color) => (
              <button
                key={color}
                type="button"
                aria-label={t(`taskTags.${color}`)}
                aria-pressed={newColor === color}
                onClick={() => setNewColor(color)}
                className={cn(
                  'size-5 shrink-0 rounded-full',
                  newColor === color && 'shadow-[0_0_0_2px_var(--focus-ring)]',
                  color === 'white' && 'shadow-[inset_0_0_0_1px_var(--task-tag-white-check)]',
                )}
                style={{ backgroundColor: `var(--task-tag-${color})` }}
              />
            ))}
          </div>
          <button
            type="button"
            onClick={() => void createTag()}
            disabled={!newName.trim()}
            className="rounded-md bg-[var(--accent-cta-bg)] px-2 py-1 text-xs text-[var(--accent-cta-text)] disabled:opacity-40"
          >
            {t('taskTags.create')}
          </button>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => setCreating(true)}
          className={cn(MENU_ITEM_CLASS, 'w-full')}
        >
          <Plus size={14} className="shrink-0" />
          <span className="truncate">{t('taskTags.add')}</span>
        </button>
      )}
      <button
        type="button"
        onClick={onDone}
        className="mt-1 rounded-md border border-[var(--cmd-palette-border)] px-2 py-1 text-xs"
      >
        {t('taskTags.done')}
      </button>
    </div>
  );
}
