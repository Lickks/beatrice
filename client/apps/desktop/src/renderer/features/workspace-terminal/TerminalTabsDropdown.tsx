/**
 * 终端页签下拉 —— 页签行右端那个 ▾，列出本工作区所有打开着的终端。
 *
 * 页签一多，横向的页签条就只剩几个字宽、认不出谁是谁；这个下拉给出一个竖排的
 * 全量清单（搜索框 + 名字 + 打开时长 + 直接关闭），是页签条之外的第二条入口
 * （对齐 ZCode 的「搜索标签页」浮层）。
 *
 * 数据直接读工作区 bucket，不自己拉 IPC —— 页签条与下拉必须是同一份真相，否则
 * 会出现"页签上有一条、下拉里没有"。
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { ChevronDown, Search, Terminal as TerminalIcon, X } from 'lucide-react';

import { cn } from '@/lib/utils';
import type { WorkspaceTerminalBucket } from './store';

const DROPDOWN_WIDTH = 260;
const VIEWPORT_PADDING = 8;
const ANCHOR_GAP = 4;

interface Props {
  bucket: WorkspaceTerminalBucket;
  activeTabId: string | null;
  onActivate: (tabId: string) => void;
  onClose: (tabId: string) => void;
}

export function TerminalTabsDropdown({ bucket, activeTabId, onActivate, onClose }: Props) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  // 关闭时清掉搜索词 —— 下次打开应该是全量列表，而不是接着上次的过滤（用户多半
  // 是在找另一条终端）。
  useEffect(() => {
    if (!open) setQuery('');
  }, [open]);

  // 定位：portal 到 body，按锚点 rect 摆位。与 AddTabDropdown 同一套（面板窄于
  // 下拉宽度时留在面板内会被 Shell 的 overflow-hidden 裁掉左圆角）。
  useLayoutEffect(() => {
    if (!open) return;
    let raf = 0;
    const track = () => {
      const rect = anchorRef.current?.getBoundingClientRect();
      if (!rect || (rect.width === 0 && rect.height === 0)) {
        setOpen(false);
        return;
      }
      const alignRight = window.innerWidth - rect.left < DROPDOWN_WIDTH + VIEWPORT_PADDING;
      const raw = alignRight ? rect.right - DROPDOWN_WIDTH : rect.left;
      const maxLeft = window.innerWidth - DROPDOWN_WIDTH - VIEWPORT_PADDING;
      const left = Math.max(VIEWPORT_PADDING, Math.min(raw, maxLeft));
      const top = rect.bottom + ANCHOR_GAP;
      setPos((prev) => (prev && prev.top === top && prev.left === left ? prev : { top, left }));
      raf = requestAnimationFrame(track);
    };
    track();
    return () => cancelAnimationFrame(raf);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (panelRef.current?.contains(target) || anchorRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const items = useMemo(
    () =>
      bucket.tabs.map((tab, index) => ({
        id: tab.id,
        // 与页签同名：位置序号，关掉一条后面的会顺次前移。
        label: t('rightSidebar.terminal.tabOrdinal', { n: index + 1 }),
        openedAt: typeof (tab as { createdAt?: number }).createdAt === 'number'
          ? (tab as { createdAt: number }).createdAt
          : null,
      })),
    [bucket.tabs, t],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    return items.filter((item) => item.label.toLowerCase().includes(q));
  }, [items, query]);

  return (
    <>
      <div ref={anchorRef} className="flex shrink-0 items-center">
        <button
          type="button"
          aria-label={t('rightSidebar.terminal.tabOverview')}
          aria-haspopup="dialog"
          aria-expanded={open}
          title={t('rightSidebar.terminal.tabOverview')}
          onClick={() => setOpen((v) => !v)}
          className={cn(
            'inline-flex h-6 w-6 items-center justify-center rounded-md transition-colors',
            open
              ? 'bg-[var(--surface)] text-[var(--text-primary)]'
              : 'text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
          )}
        >
          <ChevronDown size={13} />
        </button>
      </div>
      {open &&
        createPortal(
          <div
            ref={panelRef}
            role="dialog"
            data-testid="terminal-tabs-dropdown"
            data-rsb-territory=""
            className="fixed z-50 flex max-h-[60vh] w-[260px] flex-col overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-1 outline-none"
            style={{
              boxShadow: 'var(--shadow-menu)',
              top: pos?.top ?? 0,
              left: pos?.left ?? 0,
              visibility: pos ? 'visible' : 'hidden',
            }}
          >
            <div className="flex items-center gap-1.5 rounded-lg bg-[var(--surface-hover)] px-2 py-1">
              <Search size={12} className="shrink-0 text-[var(--text-tertiary)]" />
              <input
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t('rightSidebar.terminal.searchPlaceholder')}
                className="min-w-0 flex-1 bg-transparent text-12 text-[var(--text-primary)] outline-none placeholder:text-[var(--text-tertiary)]"
              />
            </div>
            <div className="px-2.5 pt-2 pb-1 text-10 font-medium text-[var(--text-tertiary)]">
              {t('rightSidebar.terminal.openTabs')}
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto">
              {filtered.length === 0 ? (
                <div className="px-2.5 py-3 text-12 text-[var(--text-tertiary)]">
                  {t('rightSidebar.terminal.noTabsFound')}
                </div>
              ) : (
                filtered.map((item) => (
                  <Row
                    key={item.id}
                    label={item.label}
                    openedAt={item.openedAt}
                    active={item.id === activeTabId}
                    onActivate={() => {
                      onActivate(item.id);
                      setOpen(false);
                    }}
                    onClose={() => onClose(item.id)}
                    closeLabel={t('rightSidebar.terminal.closeTab')}
                  />
                ))
              )}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}

function Row({
  label,
  openedAt,
  active,
  onActivate,
  onClose,
  closeLabel,
}: {
  label: string;
  openedAt: number | null;
  active: boolean;
  onActivate: () => void;
  onClose: () => void;
  closeLabel: string;
}) {
  return (
    <div
      className={cn(
        'group flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-13',
        active ? 'bg-[var(--surface-hover)]' : 'hover:bg-[var(--surface-hover)]',
      )}
    >
      <button
        type="button"
        onClick={onActivate}
        className="flex min-w-0 flex-1 items-center gap-2 text-left text-[var(--text-primary)]"
      >
        <TerminalIcon size={13} className="shrink-0 text-[var(--text-tertiary)]" />
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {openedAt !== null && (
          <span className="shrink-0 text-11 text-[var(--text-tertiary)]">
            <OpenedAgo at={openedAt} />
          </span>
        )}
      </button>
      <button
        type="button"
        aria-label={closeLabel}
        title={closeLabel}
        onClick={(e) => {
          e.stopPropagation();
          onClose();
        }}
        className="inline-flex size-4 shrink-0 items-center justify-center rounded-full text-[var(--text-tertiary)] opacity-0 transition-opacity hover:text-[var(--text-primary)] group-hover:opacity-100"
      >
        <X size={10} />
      </button>
    </div>
  );
}

/**
 * 「刚刚 / N 分钟前 / N 小时前」—— 打开时长。
 *
 * 每分钟自算一次（不订阅时钟，只在渲染时取当前时间并起一个分钟级刷新）：这个浮层
 * 的寿命通常是几秒，分钟粒度足够，值也只在打开期间变化。
 */
function OpenedAgo({ at }: { at: number }) {
  const { t } = useTranslation();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const minutes = Math.max(0, Math.floor((now - at) / 60_000));
  if (minutes < 1) return <>{t('rightSidebar.terminal.openedJustNow')}</>;
  if (minutes < 60) return <>{t('rightSidebar.terminal.openedMinutesAgo', { count: minutes })}</>;
  return (
    <>{t('rightSidebar.terminal.openedHoursAgo', { count: Math.floor(minutes / 60) })}</>
  );
}
