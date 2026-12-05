// Modified by the Beatrice project.
import { BellOff } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { DropdownMenuItem } from '@/components/ui/dropdown-menu';
import type { Session } from '@/lib/ccAgent.types';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { MENU_ITEM_CLASS } from './menuStyles';
import { setSessionNotificationsMuted } from './sessionNotificationMute';

export function SessionNotificationMuteMenuItem({ session, disabled }: { session: Session; disabled?: boolean }) {
  const { t } = useTranslation();
  // device-link 镜像的会话由来源桌面管理。当前桌面上的 AWB / SSH 会话走同一本地设置。
  if (session.deviceLinkDeviceId) return null;
  const muted = session.notificationsMuted === true;
  return (
    <DropdownMenuItem
      className={MENU_ITEM_CLASS}
      disabled={disabled}
      data-testid="session-toggle-notification-mute"
      onSelect={() => {
        void setSessionNotificationsMuted(session, !muted).catch(() => {
          toast.error(t('ccAgent.sidebar.muteNotificationsFailed'));
        });
      }}
    >
      {t(muted ? 'ccAgent.sidebar.sessionMenu.unmuteNotifications' : 'ccAgent.sidebar.sessionMenu.muteNotifications')}
    </DropdownMenuItem>
  );
}

export function SessionNotificationMuteIcon({ isActive, className }: { isActive: boolean; className?: string }) {
  const { t } = useTranslation();
  const label = t('ccAgent.sidebar.status.notificationsMuted');
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      data-testid="session-notifications-muted"
      className={cn(
        'inline-flex shrink-0',
        isActive ? 'text-sidebar-item-active-foreground/70' : 'text-[var(--text-secondary)]',
        className,
      )}
    >
      <BellOff size={14} aria-hidden />
    </span>
  );
}
