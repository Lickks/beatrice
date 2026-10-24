/**
 * Team 布局的全局搜索（照 Multica search-trigger / search-command）：侧栏顶部的入口按钮 + Cmd/Ctrl-K 弹层。
 * 搜 `GET /team/v1/spaces/{id}/search?q=`，按组列出任务（已完成 / 已取消的单独一组排在后面）、项目、数字员工、
 * 小队、Skills、评论片段；↑↓ 选择、回车跳转、Esc 关闭。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { Search } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { cn } from '@/lib/utils';

import { qs, teamApi } from '../api';
import { teamPath } from '../nav';

interface SearchResult {
  issues: { id: string; identifier: string; title: string; status_category: string | null; status_name: string }[];
  projects: { id: string; title: string }[];
  employees: { id: string; name: string }[];
  squads: { id: string; name: string }[];
  skills: { id: string; name: string }[];
  comments: { id: string; issue_id: string; issue_identifier: string; issue_title: string; snippet: string }[];
}

interface Item {
  key: string;
  group: string;
  label: string;
  hint?: string;
  page: string;
}

/** 把结果摊平成一列（组的顺序即显示顺序），回车 / 点击跳 `page`。 */
export function flattenResults(r: SearchResult): Item[] {
  const closed = (c: string | null) => c === 'done' || c === 'closed';
  const issue = (i: SearchResult['issues'][number], group: string): Item => ({
    key: `issue:${i.id}`, group, label: i.title, hint: i.identifier, page: `issues/${i.id}`,
  });
  return [
    ...r.issues.filter((i) => !closed(i.status_category)).map((i) => issue(i, 'issues')),
    ...r.projects.map((p) => ({ key: `project:${p.id}`, group: 'projects', label: p.title, page: `projects/${p.id}` })),
    ...r.employees.map((e) => ({ key: `employee:${e.id}`, group: 'employees', label: e.name, page: `employees/${e.id}` })),
    ...r.squads.map((s) => ({ key: `squad:${s.id}`, group: 'squads', label: s.name, page: `squads/${s.id}` })),
    ...r.skills.map((s) => ({ key: `skill:${s.id}`, group: 'skills', label: s.name, page: `skills/${s.id}` })),
    ...r.comments.map((c) => ({
      key: `comment:${c.id}`, group: 'comments', label: c.snippet, hint: `${c.issue_identifier} ${c.issue_title}`,
      page: `issues/${c.issue_id}`,
    })),
    ...r.issues.filter((i) => closed(i.status_category)).map((i) => issue(i, 'closed')),
  ];
}

export function TeamSearch({ spaceId }: { spaceId: string }) {
  const { t } = useTranslation('team');
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<Item[]>([]);
  const [active, setActive] = useState(0);
  const isMac = window.electronAPI?.platform === 'darwin';

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    const q = query.trim();
    if (!open || !q) return setItems([]);
    let alive = true;
    const timer = setTimeout(() => {
      teamApi
        .get<SearchResult>(`/team/v1/spaces/${encodeURIComponent(spaceId)}/search${qs({ q })}`)
        .then((r) => {
          if (!alive) return;
          setItems(r ? flattenResults(r) : []);
          setActive(0);
        })
        .catch(() => alive && setItems([]));
    }, 150);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [open, query, spaceId]);

  const close = (next: boolean) => {
    setOpen(next);
    if (!next) {
      setQuery('');
      setItems([]);
    }
  };
  const go = (item: Item | undefined) => {
    if (!item) return;
    close(false);
    navigate(teamPath(spaceId, item.page));
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (items.length) setActive((i) => (i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length);
    } else if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault();
      go(items[active]);
    }
  };

  const rows = useMemo(() => items.map((item, index) => ({ item, index, header: index === 0 || items[index - 1].group !== item.group })), [items]);

  return (
    <Dialog.Root open={open} onOpenChange={close}>
      <Dialog.Trigger asChild>
        <button
          type="button"
          className="flex h-8 w-full items-center gap-2.5 rounded-full px-3 text-sm text-muted-foreground transition-colors hover:bg-sidebar-item-hover"
        >
          <Search size={15} strokeWidth={1.8} className="shrink-0" />
          <span className="min-w-0 flex-1 truncate text-left">{t('search.trigger')}</span>
          <kbd className="text-11 text-muted-foreground">{isMac ? '⌘K' : 'Ctrl K'}</kbd>
        </button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          aria-describedby={undefined}
          className="modal-panel fixed inset-x-0 top-[15vh] z-[10000] mx-auto flex max-h-[60vh] w-[600px] max-w-[calc(100vw-32px)] flex-col overflow-hidden p-0"
          style={WINDOW_NO_DRAG_STYLE}
        >
          <Dialog.Title className="sr-only">{t('search.trigger')}</Dialog.Title>
          <div className="flex items-center gap-2 border-b border-[var(--border-default)] px-3">
            <Search className="h-4 w-4 shrink-0 text-[var(--text-tertiary)]" />
            <input
              autoFocus
              role="combobox"
              aria-expanded={items.length > 0}
              aria-controls="team-search-results"
              aria-activedescendant={items[active] ? `team-search-${active}` : undefined}
              aria-label={t('search.placeholder')}
              placeholder={t('search.placeholder')}
              className="h-11 min-w-0 flex-1 bg-transparent text-sm outline-none"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={onKeyDown}
            />
          </div>
          <div id="team-search-results" role="listbox" aria-label={t('search.placeholder')} className="min-h-0 flex-1 overflow-auto p-1">
            {rows.map(({ item, index, header }) => (
              <div key={item.key}>
                {header && <div className="px-2 pb-0.5 pt-2 text-xs text-[var(--text-tertiary)]">{t(`search.groups.${item.group}`)}</div>}
                <div
                  id={`team-search-${index}`}
                  role="option"
                  aria-selected={index === active}
                  className={cn(
                    'flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm',
                    index === active && 'bg-[var(--surface-hover)]',
                  )}
                  onMouseMove={() => setActive(index)}
                  onClick={() => go(item)}
                >
                  {item.group !== 'comments' && item.hint && (
                    <span className="shrink-0 text-xs text-[var(--text-tertiary)]">{item.hint}</span>
                  )}
                  <span className="min-w-0 flex-1 truncate">{item.label}</span>
                  {item.group === 'comments' && (
                    <span className="max-w-[40%] shrink-0 truncate text-xs text-[var(--text-tertiary)]">{item.hint}</span>
                  )}
                </div>
              </div>
            ))}
            {query.trim() && !items.length && (
              <p className="px-2 py-6 text-center text-sm text-[var(--text-tertiary)]">{t('search.empty')}</p>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
