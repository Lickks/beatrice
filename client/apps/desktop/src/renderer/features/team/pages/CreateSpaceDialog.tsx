/**
 * 新建团队空间（占位，第 1 项实现）。切换器里点「新建团队空间」打开；建好后调 onCreated，
 * 切换器负责刷新列表并切到新空间。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';

import type { TeamSpace } from '../useTeamSpaces';

export function CreateSpaceDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (space: TeamSpace) => void;
}) {
  const { t } = useTranslation('team');
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-0 z-[10000] m-auto h-fit w-[420px] max-w-[calc(100vw-32px)] p-4"
          style={WINDOW_NO_DRAG_STYLE}
          aria-describedby={undefined}
        >
          <Dialog.Title className="text-lg font-medium">{t('switcher.createSpace')}</Dialog.Title>
          <p className="mt-3 text-sm text-muted-foreground">{t('placeholder')}</p>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
