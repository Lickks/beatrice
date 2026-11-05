/**
 * 团队模式列表行的统一规格（照 Multica：对话列表行与收件箱行同一套）。
 *
 * 凡是「一行一个对象、可选中或可悬停」的列表行都从这里取外壳和字号；行内的颜色、
 * 图标和具体内容仍由各处自己决定。规格正本在 docs/design-rules/DESIGN.md 的「Team 列表行」一节，
 * 改这里的值要同步改那一节。
 */

/** 外壳：圆角、横向内边距、行内间距、焦点环。调用处自己加 group / relative / cursor。 */
export const LIST_ROW_BASE = 'flex w-full min-w-0 items-center gap-2.5 rounded-md px-2 outline-none focus-visible:ring-1 focus-visible:ring-ring';

/** 两行式行（标题 + 第二行）的固定高度；悬停操作和确认条不会让列表跳动 */
export const LIST_ROW_TWO_LINE = 'h-14';

/** 标题字号（14px，即 Multica 的 text-body） */
export const LIST_ROW_TITLE = 'text-sm';

/** 第二行、时间等次要文字字号 */
export const LIST_ROW_META = 'text-12';

/** 行尾「…」菜单按钮：24px 方块，平时透明，悬停或键盘聚焦或菜单打开时淡入 */
export const LIST_ROW_MENU_TRIGGER =
  'flex h-6 w-6 shrink-0 items-center justify-center self-start rounded text-muted-foreground opacity-0 hover:bg-[var(--surface-hover)] hover:text-foreground focus:opacity-100 group-hover:opacity-100 aria-expanded:opacity-100';

/** 行头像尺寸：两行式行统一用 lg */
export const LIST_ROW_AVATAR_SIZE = 'lg' as const;

/** 选中：浅色底 + 内阴影描边；未选中：悬停时浅色底 */
export function listRowState(selected: boolean): string {
  return selected ? 'bg-[var(--surface-chip)] shadow-[inset_0_0_0_1px_var(--border-default)]' : 'hover:bg-[var(--surface-hover)]';
}
