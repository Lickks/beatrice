import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { useAuth } from '@/contexts/AuthContext';
import { useLogout } from '@/hooks/useLogout';
import { AccountDeletionSection } from './AccountDeletionSection';

export function LogoutSection() {
  const { mode, user, exitLocalMode } = useAuth();
  const { handleLogout } = useLogout();
  const { t } = useTranslation();

  // AWB 管理端 operator 身份：登出走 Workbench Server（吊销 token + 清本地身份）。
  const isAwbOperator = user?.id?.startsWith('awb:') ?? false;
  // 本地模式无账号不显示；云账号与原版一致；AWB 身份也显示（原版按钮样式）。
  if (mode !== 'cloud' && !isAwbOperator) return null;

  const handleClick = async () => {
    if (isAwbOperator) {
      try {
        await window.electronAPI?.awb?.logout();
        await exitLocalMode();
        toast.success(
          t('settings.awb.loggedOut', { defaultValue: '已登出 Workbench Server' }),
        );
      } catch (e) {
        toast.error(e instanceof Error ? e.message : String(e));
      }
      return;
    }
    await handleLogout();
  };

  return (
    <div className="flex flex-col gap-2.5">
      <button
        type="button"
        onClick={() => void handleClick()}
        aria-label={t('settings.logout.aria')}
        className={cn(
          'flex h-[42px] w-full items-center justify-center rounded-full',
          'bg-[var(--settings-logout-bg)]',
          'border border-[var(--settings-logout-border)]',
          'text-13 font-medium text-[var(--settings-logout-text)]',
          'hover:bg-[var(--settings-logout-hover-bg)]',
          'transition-colors',
        )}
      >
        {t('settings.logout.button')}
      </button>
      {mode === 'cloud' && <AccountDeletionSection />}
    </div>
  );
}
