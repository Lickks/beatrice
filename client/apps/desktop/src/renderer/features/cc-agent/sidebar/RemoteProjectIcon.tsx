import { Globe, MonitorOff, MonitorSmartphone, Server } from 'lucide-react';

import { cn } from '@/lib/utils';
import type { DeviceLinkConnectionStatus } from '@/lib/ccAgent.types';

/**
 * `ssh` is the AWB Server (a globe — somewhere out there, managed for you).
 * `ssh-host` is a machine the user owns and configured themselves, whose files
 * are only reachable through the ssh_* tools — a different thing, so a
 * different icon.
 */
type RemoteProjectIconKind = 'device-link' | 'ssh' | 'ssh-host';

interface RemoteProjectIconProps {
  kind: RemoteProjectIconKind;
  size?: number;
  strokeWidth?: number;
  connectionStatus?: DeviceLinkConnectionStatus | null;
  className?: string;
}

/** Sidebar remote-project icon shared by project headers and remote session rows. */
export function RemoteProjectIcon({
  kind,
  size = 14,
  strokeWidth = 2,
  connectionStatus,
  className,
}: RemoteProjectIconProps) {
  const disconnected = kind === 'device-link' && connectionStatus === 'disconnected';
  const Icon = disconnected
    ? MonitorOff
    : kind === 'device-link'
      ? MonitorSmartphone
      : kind === 'ssh-host'
        ? Server
        : Globe;
  return (
    <Icon
      size={size}
      strokeWidth={strokeWidth}
      className={cn('shrink-0', disconnected && 'opacity-75', className)}
      aria-hidden
    />
  );
}
