/**
 * 受阻任务的「等谁、等什么」：标题下一行 + 属性区一行，等任务时编号可点；
 * 手动改成受阻（或点属性区那行）时弹出可选填的「等谁 / 做什么」（{@link UnblockDialog}）。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { Hourglass } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/input';

import { teamPath } from '../../nav';
import { useIssueCatalog } from '../catalog';
import { ActorAvatar } from '../../avatar/ActorAvatar';
import { AssigneePicker, PropertyButton } from '../pickers';
import type { ActorType, TeamIssue } from '../types';
import { isBlocked, unblockPayload, unblockText } from '../unblock';

/** 标题下：「⌛ 等 张三：提供密码」/「⌛ 等任务 S-12」（编号可点）；没写明或不是受阻时不显示 */
export function BlockedOnLine({ issue }: { issue: TeamIssue }) {
  const { t } = useTranslation('teamIssues');
  const navigate = useNavigate();
  const u = issue.unblock;
  if (!isBlocked(issue.status) || !u) return null;
  return (
    <div
      className="mt-2 flex min-w-0 items-center gap-1.5 rounded-md bg-[var(--error-bg)] px-2.5 py-1.5 text-13 text-[var(--error-fg)]"
      data-blocked-on
    >
      <Hourglass className="h-3.5 w-3.5 shrink-0" />
      {u.issue_id ? (
        <button
          type="button"
          className="min-w-0 truncate text-left hover:underline"
          title={u.title}
          onClick={() => navigate(teamPath(issue.space_id, `issues/${u.issue_id}`))}
        >
          {unblockText(t, u)}
          {u.title && <span className="ml-1 text-[var(--text-secondary)]">{u.title}</span>}
        </button>
      ) : (
        <span className="min-w-0 whitespace-pre-wrap break-words">{unblockText(t, u)}</span>
      )}
    </div>
  );
}

/** 属性区「在等」一行的值：点开改等谁 / 做什么；等任务时点编号跳过去 */
export function BlockedOnField({ issue, onEdit }: { issue: TeamIssue; onEdit: () => void }) {
  const { t } = useTranslation('teamIssues');
  const navigate = useNavigate();
  const u = issue.unblock;
  if (u?.issue_id) {
    return (
      <PropertyButton
        label={`${u.identifier ?? ''} ${u.title ?? ''}`.trim()}
        onClick={() => navigate(teamPath(issue.space_id, `issues/${u.issue_id}`))}
      />
    );
  }
  return (
    <PropertyButton
      icon={u?.owner_id ? <ActorAvatar name={u.owner_name ?? ''} type={u.owner_type} id={u.owner_id} hoverCard /> : undefined}
      label={u ? unblockText(t, u) : undefined}
      title={u ? unblockText(t, u) : undefined}
      placeholder={t('blocked.notSet')}
      onClick={onEdit}
    />
  );
}

/**
 * 「等谁 / 做什么」（都可不填）：两样都填了确认时带上 `unblock`，对方会收到通知；
 * 改成受阻时「跳过」= 照样标受阻、不写明。
 */
export function UnblockDialog({
  issue,
  open,
  onOpenChange,
  onConfirm,
}: {
  issue: TeamIssue;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** null = 不写明（或清掉已写的） */
  onConfirm: (unblock: ReturnType<typeof unblockPayload>) => void;
}) {
  const { t } = useTranslation('teamIssues');
  const catalog = useIssueCatalog();
  const current = issue.unblock?.owner_id ? issue.unblock : null;
  const [owner, setOwner] = useState<{ type: ActorType | null; id: string | null }>({ type: null, id: null });
  const [ask, setAsk] = useState('');
  useEffect(() => {
    if (!open) return;
    setOwner({ type: (current?.owner_type as ActorType) ?? null, id: current?.owner_id ?? null });
    setAsk(current?.ask ?? '');
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const payload = unblockPayload(owner, ask);
  const partial = !payload && Boolean(owner.id || ask.trim());
  const done = (value: ReturnType<typeof unblockPayload>) => {
    onOpenChange(false);
    onConfirm(value);
  };
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-x-0 top-[15vh] z-[10000] mx-auto flex h-fit w-[480px] max-w-[calc(100vw-32px)] flex-col gap-3 p-4"
          style={WINDOW_NO_DRAG_STYLE}
          aria-describedby={undefined}
        >
          <div>
            <Dialog.Title className="text-sm font-medium">{t('blocked.dialogTitle', { id: issue.identifier })}</Dialog.Title>
            <p className="mt-0.5 text-xs text-[var(--text-tertiary)]">{t('blocked.dialogHint')}</p>
          </div>
          <div className="flex items-center gap-2">
            <span className="w-20 shrink-0 text-xs text-[var(--text-secondary)]">{t('blocked.who')}</span>
            <AssigneePicker
              type={owner.type}
              id={owner.id}
              squads={false}
              allowNone={false}
              ariaLabel={t('blocked.who')}
              onChange={(type, id) => setOwner({ type, id })}
              trigger={
                <PropertyButton
                  icon={owner.id ? <ActorAvatar name={catalog.actorName(owner.type, owner.id)} type={owner.type} id={owner.id} /> : undefined}
                  label={owner.id ? catalog.actorName(owner.type, owner.id) : undefined}
                  placeholder={t('blocked.whoPlaceholder')}
                />
              }
            />
          </div>
          <div className="flex items-start gap-2">
            <span className="w-20 shrink-0 pt-2 text-xs text-[var(--text-secondary)]">{t('blocked.ask')}</span>
            <Textarea
              aria-label={t('blocked.ask')}
              rows={3}
              className="flex-1"
              value={ask}
              placeholder={t('blocked.askPlaceholder')}
              onChange={setAsk}
            />
          </div>
          {partial && <p className="text-xs text-[var(--text-tertiary)]">{t('blocked.partial')}</p>}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" size="sm" compact onClick={() => done(null)}>
              {current ? t('blocked.clear') : t('blocked.skip')}
            </Button>
            <Button variant="cta" size="sm" compact disabled={!payload} onClick={() => done(payload)}>
              {t('blocked.confirm')}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
