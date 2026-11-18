import { ArrowDown } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';

import type { TimelineEntry } from '../types';

export function JumpToLatest({ scroller, entries }: { scroller: HTMLElement | null; entries: TimelineEntry[] }) {
  const { t } = useTranslation('teamIssues');
  const [away, setAway] = useState(false);
  const [seen, setSeen] = useState<string | null>(null);
  const keys = useMemo(() => entries.flatMap((entry) =>
    entry.type === 'comment' && !entry.deleted_at ? [`${entry.created_at} ${entry.id}`] : []), [entries]);
  const last = keys.at(-1) ?? null;
  useEffect(() => {
    if (!scroller) return;
    const update = () => setAway(scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight > 120);
    update();
    scroller.addEventListener('scroll', update, { passive: true });
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    resize?.observe(scroller);
    if (scroller.firstElementChild) resize?.observe(scroller.firstElementChild);
    return () => {
      resize?.disconnect();
      scroller.removeEventListener('scroll', update);
    };
  }, [scroller]);
  useEffect(() => {
    if (!away || seen === null) setSeen(last);
  }, [away, last, seen]);
  if (!scroller || !away || entries.length === 0) return null;
  const fresh = seen === null ? 0 : keys.filter((key) => key > seen).length;
  return (
    <Button
      type="button"
      size="sm"
      variant="secondary"
      className="absolute bottom-5 right-9 z-30 shadow-sm"
      data-find-ignore
      onClick={() => {
        scroller.scrollTop = scroller.scrollHeight;
        setSeen(last);
        setAway(false);
      }}
    >
      <ArrowDown size={13} />
      {fresh > 0 ? t('detail.jumpLatestUnread', { count: fresh }) : t('detail.jumpLatest')}
    </Button>
  );
}
