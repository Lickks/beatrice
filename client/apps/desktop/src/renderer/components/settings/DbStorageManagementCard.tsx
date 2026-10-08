/**
 * DbStorageManagementCard —— 设置「存储」页：本机数据库占用。
 *
 * 只读统计当前账号本机 SQLite 数据库（含 -wal / -shm / -journal）的文件大小，
 * 不打开数据库、不清理。媒体文件与缓存仍由关于页的 StorageManagementCard 管理。
 */

import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { RefreshCw } from 'lucide-react';

import { cn } from '@/lib/utils';
import { formatBytes } from '@/features/cc-agent/workdir-browse/lib/fileMeta';
import { Button } from '@/components/ui/button';

export function DbStorageManagementCard() {
  const { t } = useTranslation();
  const [databaseBytes, setDatabaseBytes] = useState<number | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [failed, setFailed] = useState(false);
  const busyRef = useRef(false);

  const refresh = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setRefreshing(true);
    try {
      const result = await window.electronAPI.localDb.measureDatabaseSize();
      setDatabaseBytes(result.databaseBytes);
      setFailed(false);
    } catch {
      setFailed(true);
    } finally {
      busyRef.current = false;
      setRefreshing(false);
    }
  };

  useEffect(() => {
    void refresh();
  }, []);

  return (
    <div id="settings-storage-section" className="flex flex-col gap-3">
      <div className="px-0.5">
        <h2 className="text-16 font-medium leading-[1.2] text-[var(--settings-section-title)]">
          {t('settings.dbStorage.title')}
        </h2>
        <p className="mt-1 text-13 leading-[1.5] text-[var(--settings-section-desc)]">
          {t('settings.dbStorage.description')}
        </p>
      </div>

      <div
        className={cn(
          'flex items-center justify-between gap-4 rounded-xl px-5 py-5',
          'bg-[var(--settings-theme-card-bg)]',
          'border border-[var(--settings-theme-card-border)]',
        )}
      >
        <div className="min-w-0">
          <strong
            data-testid="db-storage-usage"
            className="block text-24 font-medium leading-none text-[var(--settings-section-title)]"
          >
            {databaseBytes === null
              ? t('settings.dbStorage.unknown')
              : t('settings.dbStorage.usage', { size: formatBytes(databaseBytes) })}
          </strong>
          {failed && (
            <span className="mt-1 block text-11 text-[var(--warning-fg)]">
              {t('settings.dbStorage.refreshFailed')}
            </span>
          )}
        </div>
        <Button
          variant="secondary"
          size="md"
          className="gap-1.5"
          onClick={() => void refresh()}
          loading={refreshing}
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden />
          {t('settings.dbStorage.refresh')}
        </Button>
      </div>

      <p className="px-0.5 text-12 leading-[1.5] text-[var(--settings-section-sublabel)]">
        {t('settings.dbStorage.mediaHint')}
      </p>
    </div>
  );
}
