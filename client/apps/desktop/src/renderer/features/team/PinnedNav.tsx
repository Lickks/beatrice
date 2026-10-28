/**
 * 侧栏「置顶」区（照 Multica app-sidebar PinRow）：图标按类型画（任务 = 状态圈、项目 = 项目图标、保存的视图 = 图层），
 * 悬停出 ✕ 取消置顶，超过 5 项只显示前 5 个、底部「再显示 N 项…」/「收起」。能拖着排序（和 Solo 侧栏同一个 SortableList）。
 */
import { Layers, X } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { NavLink } from 'react-router-dom';

import { SortableList } from '@/components/sidebar/SortableList';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

import { StatusIcon } from './issues/icons';
import type { StatusCategory } from './issues/types';
import { teamPath } from './nav';
import { NAV_ROW_ACTIVE_CLASS, NAV_ROW_CLASS } from './NavBits';
import { ProjectIcon } from './projects/pickers';

export interface TeamPinItem {
  id: string;
  item_type: 'issue' | 'project' | 'view';
  item_id: string;
  title?: string;
  /** 任务：状态 key / 分类 / 颜色 */
  status?: string;
  status_category?: StatusCategory | null;
  status_color?: string;
  /** 项目：图标 */
  icon?: string;
}

export const PINNED_PREVIEW_LIMIT = 5;

/** 置顶项的页面：任务 / 项目详情；保存的视图打开任务页并选中它。 */
export function pinPath(pin: TeamPinItem): string {
  const id = encodeURIComponent(pin.item_id);
  if (pin.item_type === 'view') return `issues?view=${id}`;
  return `${pin.item_type === 'project' ? 'projects' : 'issues'}/${id}`;
}

const pinId = (pin: TeamPinItem) => pin.id;

function PinIcon({ pin }: { pin: TeamPinItem }) {
  if (pin.item_type === 'view') return <Layers size={15} strokeWidth={1.8} className="shrink-0" />;
  if (pin.item_type === 'project') {
    return (
      <span className="flex w-[15px] shrink-0 items-center justify-center text-13 leading-none">
        <ProjectIcon value={pin.icon ?? ''} />
      </span>
    );
  }
  return (
    <span className="flex w-[15px] shrink-0 items-center justify-center">
      <StatusIcon statusKey={pin.status} category={pin.status_category} color={pin.status_color || undefined} />
    </span>
  );
}

function PinRow({ spaceId, pin, onUnpin }: { spaceId: string; pin: TeamPinItem; onUnpin: (id: string) => void }) {
  const { t } = useTranslation('team');
  return (
    <div className="group/pin relative">
      <NavLink
        to={teamPath(spaceId, pinPath(pin))}
        draggable={false}
        className={({ isActive }) => cn(NAV_ROW_CLASS, isActive && NAV_ROW_ACTIVE_CLASS)}
      >
        <PinIcon pin={pin} />
        <span className="min-w-0 flex-1 truncate">{pin.title || pin.item_id}</span>
      </NavLink>
      {/* 放在链接外面，不进链接的可访问名；盖在行尾，data-no-drag 让它不起拖拽 */}
      <Tip text={t('nav.unpin')} side="top" delay={200}>
        <button
          type="button"
          data-no-drag
          aria-label={t('nav.unpin')}
          className="absolute right-2 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded-full bg-sidebar-item-hover text-[var(--sidebar-list-muted)] opacity-0 transition-opacity hover:text-[var(--sidebar-nav-text)] focus-visible:opacity-100 group-hover/pin:opacity-100"
          onClick={() => onUnpin(pin.id)}
        >
          <X size={12} strokeWidth={2} />
        </button>
      </Tip>
    </div>
  );
}

export function PinnedList({
  spaceId,
  pins,
  onReorder,
  onUnpin,
}: {
  spaceId: string;
  pins: TeamPinItem[];
  onReorder: (ids: string[]) => void;
  onUnpin: (id: string) => void;
}) {
  const { t } = useTranslation('team');
  // 展开态只记当前这个空间（切走再切回收起，同 Multica）
  const [expandedSpace, setExpandedSpace] = useState<string | null>(null);
  const expanded = expandedSpace === spaceId;
  const shown = expanded ? pins : pins.slice(0, PINNED_PREVIEW_LIMIT);
  const hidden = pins.slice(shown.length);
  return (
    <>
      <SortableList
        items={shown}
        getId={pinId}
        // 只显示前 5 个时，拖的是这 5 个：藏起来的接在后面，不丢
        onReorder={(ids) => onReorder([...ids, ...hidden.map(pinId)])}
        // 默认的 filter 不让从链接起拖；置顶行整行就是链接
        filter="button, input, textarea, select, [data-no-drag]"
        className="space-y-0.5"
        renderItem={(pin) => <PinRow spaceId={spaceId} pin={pin} onUnpin={onUnpin} />}
      />
      {pins.length > PINNED_PREVIEW_LIMIT && (
        <button
          type="button"
          aria-expanded={expanded}
          className={cn(NAV_ROW_CLASS, 'h-7 text-[var(--sidebar-list-muted)]')}
          onClick={() => setExpandedSpace(expanded ? null : spaceId)}
        >
          <span className="min-w-0 flex-1 truncate text-left">
            {expanded ? t('nav.showFewerPins') : t('nav.showMorePins', { count: pins.length - PINNED_PREVIEW_LIMIT })}
          </span>
        </button>
      )}
    </>
  );
}
