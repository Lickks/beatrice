/**
 * 设置·通用（照 Multica workspace-tab）：「空间信息」一张卡片分行放图标、名称、描述、上下文、URL（只读，旁边复制按钮）、任务前缀，
 * 左边名称和说明、右边控件；「取消」/「保存」（深色主按钮）在小节标题右边，改了才能按。
 * 任务前缀平时只读，旁边「修改前缀…」开弹窗填新前缀、看清编号怎么变，确认后单独保存（照 Multica prefix dialog）。
 * 图标照 Multica Workspace logo 是右边一个圆形头像，点开选表情或写 1～2 个字（服务端图标字段存的是短文本，存不了图片）。
 * 卡片行距收紧，常见窗口高度下危险区整块在第一屏。
 * 有没保存的修改时，切设置页签（SettingsPage 的 leave guard）或离开设置页（useBlocker）先问「保存 / 放弃 / 继续编辑」。
 * owner/admin 可改，member 只读。危险区：离开（最后一个 owner 不能离开）、删除（仅 owner，输入名称确认）。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { Copy, LogOut } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useBlocker, useNavigate } from 'react-router-dom';

import {
  SETTINGS_CARD_CLASS,
  SETTINGS_ROW_CLASS,
  SETTINGS_ROW_DIVIDER_CLASS,
  SETTINGS_ROW_HINT_CLASS,
  SETTINGS_ROW_LABEL_CLASS,
  SETTINGS_SECTION_TITLE_CLASS,
} from '@/components/settings/settingsRowClasses';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { FormField } from '@/components/ui/form-field';
import { Input, Textarea } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { teamApi } from '../../api';
import { commentDrafts } from '../../comments/drafts';
import { DialogHeader } from '../../issues/DialogHeader';
import { spaceColor } from '../../NavBits';
import { useTeamSpaceId } from '../../nav';
import { normalizePrefix, spaceErrorText } from '../../spaces/spaceForm';
import { useSpace, type SpaceDetail } from '../../spaces/useSpace';
import { useSettingsLeaveGuard } from './leaveGuard';

type Draft = Pick<SpaceDetail, 'icon' | 'name' | 'description' | 'context'>;

const draftOf = (s: SpaceDetail): Draft => ({
  icon: s.icon ?? '',
  name: s.name,
  description: s.description ?? '',
  context: s.context ?? '',
});

/** 卡片里的一行：左边名称和说明，右边控件（照 Solo 设置卡片行和 Multica Workspace details）。 */
function Row({
  anchor,
  label,
  hint,
  align = 'stretch',
  children,
}: {
  /** 设置搜索跳转到这一行用的锚点（pages/settings/searchIndex） */
  anchor: string;
  label: string;
  hint?: ReactNode;
  /** end：短控件（图标、前缀）靠右，不拉满 */
  align?: 'stretch' | 'end';
  children: (control: { id: string; 'aria-describedby'?: string }) => ReactNode;
}) {
  const id = useId();
  return (
    <div data-settings-anchor={anchor} className="grid items-start gap-2 px-4 py-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] sm:gap-6">
      <div className="min-w-0 sm:pt-2">
        <label htmlFor={id} className={SETTINGS_ROW_LABEL_CLASS}>{label}</label>
        {hint && <p id={`${id}-hint`} className={cn(SETTINGS_ROW_HINT_CLASS, 'mt-1')}>{hint}</p>}
      </div>
      <div className={cn('min-w-0', align === 'end' && 'flex sm:justify-end')}>
        {children({ id, 'aria-describedby': hint ? `${id}-hint` : undefined })}
      </div>
    </div>
  );
}

const Divider = () => <div className={SETTINGS_ROW_DIVIDER_CLASS} />;

const SPACE_ICONS = ['🚀', '🎯', '🧩', '🛠️', '🧪', '📦', '📝', '📊', '💡', '🔬', '🌐', '🔒', '🎨', '📚', '🧠', '⚡', '🐞', '⭐', '🏠', '🌱', '🔥', '🤖', '💼', '🎮'];
/** 切换器里的头像只放得下 1～2 个字 */
const shortIcon = (v: string) => Array.from(v.trim()).slice(0, 2).join('');

/**
 * 空间图标：圆形头像（底色同切换器里的空间头像），点开选一个表情、写 1～2 个字，或回到名称首字。
 * 选了先进草稿，跟其他字段一起「保存」。
 */
function SpaceIconPicker({ id, spaceId, name, value, disabled, onChange }: {
  id: string;
  spaceId: string;
  name: string;
  value: string;
  disabled: boolean;
  onChange: (icon: string) => void;
}) {
  const { t } = useTranslation('teamSpaces');
  const [open, setOpen] = useState(false);
  const letter = name.trim().slice(0, 1).toUpperCase() || '?';
  const pick = (icon: string) => {
    onChange(icon);
    setOpen(false);
  };
  const face = (icon: string, size: 'lg' | 'sm') => (
    <span
      aria-hidden
      className={cn(
        'flex shrink-0 items-center justify-center rounded-full font-semibold text-white',
        size === 'lg' ? 'size-11 text-18' : 'size-8 text-13',
      )}
      style={{ backgroundColor: spaceColor(spaceId) }}
    >
      {icon || letter}
    </span>
  );
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild disabled={disabled}>
        <button id={id} type="button" aria-label={t('general.iconChange')} title={disabled ? undefined : t('general.iconChange')}
          className="rounded-full outline-none transition-[box-shadow,opacity] enabled:hover:opacity-90 enabled:hover:ring-2 enabled:hover:ring-[var(--border-default)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)] disabled:cursor-default">
          {face(value, 'lg')}
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="z-[10001] w-auto p-2">
        <div role="listbox" aria-label={t('general.iconChange')} className="grid grid-cols-6 gap-1">
          <button type="button" role="option" aria-selected={!value} aria-label={t('general.iconDefault')} title={t('general.iconDefault')}
            className={cn('flex size-9 items-center justify-center rounded-md hover:bg-[var(--surface-hover)]', !value && 'bg-[var(--surface-chip)]')}
            onClick={() => pick('')}>
            {face('', 'sm')}
          </button>
          {SPACE_ICONS.map((icon) => (
            <button key={icon} type="button" role="option" aria-selected={icon === value} aria-label={icon}
              className={cn('flex size-9 items-center justify-center rounded-md text-18 hover:bg-[var(--surface-hover)]',
                icon === value && 'bg-[var(--surface-chip)]')}
              onClick={() => pick(icon)}>
              {icon}
            </button>
          ))}
        </div>
        <Input className="mt-2 w-full" value={SPACE_ICONS.includes(value) ? '' : value} placeholder={t('general.iconCustom')}
          ariaLabel={t('general.iconCustom')} onChange={(v) => onChange(shortIcon(v))} />
      </PopoverContent>
    </Popover>
  );
}

/**
 * 修改任务前缀（照 Multica prefix dialog）：填新前缀，看 `旧-123 → 新-123`，提醒外面的旧编号不会跟着改；
 * 确认后只 PATCH 前缀，所有任务（含已完成、已取消）立即换编号。
 */
function PrefixDialog({ open, current, onOpenChange, onSubmit }: {
  open: boolean;
  current: string;
  onOpenChange: (open: boolean) => void;
  onSubmit: (prefix: string) => Promise<boolean>;
}) {
  const { t } = useTranslation('teamSpaces');
  const [value, setValue] = useState(current);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) setValue(current);
  }, [open, current]);
  const changed = value !== '' && value !== current;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!changed || busy) return;
    setBusy(true);
    const ok = await onSubmit(value);
    setBusy(false);
    if (ok) onOpenChange(false);
  };

  return (
    <Dialog.Root open={open} onOpenChange={(next) => !busy && onOpenChange(next)}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-0 z-[10000] m-auto flex h-fit max-h-[90vh] w-[440px] max-w-[calc(100vw-32px)] flex-col overflow-auto"
          style={WINDOW_NO_DRAG_STYLE}
          aria-describedby={undefined}
        >
          <DialogHeader title={t('general.prefixDialogTitle')} subtitle={t('general.prefixDialogDesc')} />
          <form className="flex flex-col gap-4 px-6 pb-5 pt-2" onSubmit={(e) => void submit(e)}>
            <FormField label={t('general.prefixNew')} hint={t('create.prefixRule')}>
              {(control) => (
                <Input {...control} autoFocus mono value={value} maxLength={10} error={value === ''}
                  onChange={(v) => setValue(normalizePrefix(v))} />
              )}
            </FormField>
            <div className="flex items-center gap-2 rounded-lg border border-[var(--border-default)] px-3 py-2 font-mono text-13">
              <span className="text-[var(--text-secondary)] line-through">{`${current}-123`}</span>
              <span aria-hidden className="text-[var(--text-secondary)]">→</span>
              <span className="font-medium">{`${value || current}-123`}</span>
            </div>
            <p className="text-12 leading-5 text-[var(--error-fg)]">{t('general.prefixWarning', { old: current })}</p>
            <div className="mt-1 flex justify-end gap-2">
              <Dialog.Close asChild>
                <Button variant="secondary" disabled={busy}>{t('common.cancel')}</Button>
              </Dialog.Close>
              <Button type="submit" variant="secondary" tone="danger-solid" disabled={!changed} loading={busy}>
                {t('general.prefixConfirm', { prefix: value || current })}
              </Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function GeneralSettings() {
  const { t } = useTranslation('teamSpaces');
  const navigate = useNavigate();
  const { confirm, confirmThree } = useConfirmDialog();
  const spaceId = useTeamSpaceId();
  const { space, members, refresh } = useSpace(spaceId);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState<'save' | 'leave' | 'delete' | null>(null);
  const [prefixOpen, setPrefixOpen] = useState(false);

  // 远端变了（自己保存、改前缀或别人改）就以远端为准，只留下本地改过还没保存的字段
  const lastSpace = useRef<SpaceDetail | null>(null);
  useEffect(() => {
    if (!space) return;
    const before = lastSpace.current?.id === space.id ? draftOf(lastSpace.current) : null;
    lastSpace.current = space;
    setDraft((d) => {
      const next = draftOf(space);
      if (d && before) for (const k of Object.keys(next) as (keyof Draft)[]) if (d[k] !== before[k]) next[k] = d[k];
      return next;
    });
  }, [space]);

  const dirty = Boolean(space && draft) && (Object.keys(draft!) as (keyof Draft)[]).some((k) => draft![k] !== draftOf(space!)[k]);
  /** 保存成功返回 true（离开前的「保存」要等它） */
  const save = async (): Promise<boolean> => {
    if (!draft) return true;
    setBusy('save');
    try {
      await teamApi.patch(`/team/v1/spaces/${encodeURIComponent(spaceId)}`, { ...draft, name: draft.name.trim() });
      toast.success(t('general.saved'));
      refresh();
      return true;
    } catch (error) {
      toast.error(spaceErrorText(t, error));
      return false;
    } finally {
      setBusy(null);
    }
  };
  const latest = useRef({ dirty, save, discard: () => {} });
  latest.current = { dirty, save, discard: () => space && setDraft(draftOf(space)) };
  /** 有没保存的修改时问一句：保存（存好才走）/ 放弃 / 继续编辑（Esc、点外面也是） */
  const askLeave = useCallback(async () => {
    if (!latest.current.dirty || !confirmThree) return true;
    const choice = await confirmThree({
      title: t('general.unsavedTitle'),
      description: t('general.unsavedBody'),
      confirmText: t('general.save'),
      tertiaryText: t('general.discard'),
      tertiaryTone: 'danger',
      cancelText: t('general.keepEditing'),
    });
    if (choice === 'confirm') return latest.current.save();
    if (choice === 'tertiary') latest.current.discard();
    return choice === 'tertiary';
  }, [confirmThree, t]);
  useSettingsLeaveGuard(askLeave);
  // 离开设置页（点侧栏、切空间）
  const blocker = useBlocker(({ currentLocation, nextLocation }) => dirty && currentLocation.pathname !== nextLocation.pathname);
  const blockerRef = useRef({ blocker, askLeave });
  blockerRef.current = { blocker, askLeave };
  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    void blockerRef.current.askLeave().then((ok) => (ok ? blockerRef.current.blocker.proceed?.() : blockerRef.current.blocker.reset?.()));
  }, [blocker.state]); // 只在刚被拦下时问一次

  if (!space || !draft) return null;

  const canManage = space.role === 'owner' || space.role === 'admin';
  const isOwner = space.role === 'owner';
  const soleOwner = isOwner && members.filter((m) => m.role === 'owner').length <= 1;
  const original = draftOf(space);
  const valid = draft.name.trim() !== '';
  const set = (patch: Partial<Draft>) => setDraft({ ...draft, ...patch });

  const savePrefix = async (issue_prefix: string): Promise<boolean> => {
    try {
      await teamApi.patch(`/team/v1/spaces/${encodeURIComponent(spaceId)}`, { issue_prefix });
      toast.success(t('general.saved'));
      refresh();
      return true;
    } catch (error) {
      toast.error(spaceErrorText(t, error));
      return false;
    }
  };

  const copySlug = async (slug: string) => {
    try {
      await navigator.clipboard.writeText(slug);
      toast.success(t('general.slugCopied'));
    } catch {
      toast.error(t('general.copyFailed'));
    }
  };

  const leave = async () => {
    const ok = await confirm({
      title: t('general.leaveConfirmTitle'),
      description: t('general.leaveConfirmDesc', { name: space.name }),
      confirmText: t('general.leaveButton'),
      confirmVariant: 'destructive',
    });
    if (!ok) return;
    setBusy('leave');
    try {
      await teamApi.post(`/team/v1/spaces/${encodeURIComponent(spaceId)}/leave`);
      commentDrafts.clearSpace(spaceId);
      navigate('/cc-agent', { replace: true });
    } catch (error) {
      toast.error(spaceErrorText(t, error));
      setBusy(null);
    }
  };

  const remove = async () => {
    const ok = await confirm({
      title: t('general.deleteConfirmTitle'),
      description: t('general.deleteConfirmDesc', { name: space.name }),
      confirmText: t('general.deleteButton'),
      confirmVariant: 'destructive',
      requireTypedConfirmation: { expected: space.name, label: t('general.deleteTypeLabel', { name: space.name }) },
    });
    if (!ok) return;
    setBusy('delete');
    try {
      await teamApi.del(`/team/v1/spaces/${encodeURIComponent(spaceId)}`);
      commentDrafts.clearSpace(spaceId);
      navigate('/cc-agent', { replace: true });
    } catch (error) {
      toast.error(spaceErrorText(t, error));
      setBusy(null);
    }
  };

  return (
    <div className="flex flex-col gap-6">
      <section className="flex flex-col gap-3" aria-label={t('general.details')}>
        <div className="flex min-h-8 items-center gap-2">
          <h3 className={cn(SETTINGS_SECTION_TITLE_CLASS, 'flex-1')}>{t('general.details')}</h3>
          {canManage && (
            <>
              <Button size="sm" variant="secondary" disabled={!dirty || busy !== null} onClick={() => setDraft(original)}>
                {t('common.cancel')}
              </Button>
              <Button size="sm" variant="cta" disabled={!dirty || !valid || busy !== null} loading={busy === 'save'}
                onClick={() => void save()}>
                {t('general.save')}
              </Button>
            </>
          )}
        </div>
        <div className={SETTINGS_CARD_CLASS}>
          <Row anchor="icon" label={t('general.icon')} hint={canManage ? t('general.iconHint') : undefined} align="end">
            {(control) => (
              <SpaceIconPicker id={control.id} spaceId={space.id} name={draft.name || space.name} value={draft.icon}
                disabled={!canManage} onChange={(icon) => set({ icon })} />
            )}
          </Row>
          <Divider />
          <Row anchor="name" label={t('general.name')}>
            {(control) => (
              <Input {...control} value={draft.name} maxLength={128} disabled={!canManage}
                onChange={(name) => set({ name })} />
            )}
          </Row>
          <Divider />
          <Row anchor="description" label={t('general.description')} hint={t('general.descriptionHint')}>
            {(control) => (
              <Textarea {...control} rows={2} value={draft.description} disabled={!canManage}
                placeholder={t('general.descriptionPlaceholder')} onChange={(description) => set({ description })} />
            )}
          </Row>
          <Divider />
          <Row anchor="context" label={t('general.context')} hint={t('general.contextHint')}>
            {(control) => (
              <Textarea {...control} rows={3} value={draft.context} disabled={!canManage}
                placeholder={t('general.contextPlaceholder')} onChange={(context) => set({ context })} />
            )}
          </Row>
          <Divider />
          <Row anchor="slug" label={t('general.slug')} hint={t('general.slugHint')}>
            {(control) => (
              <div className="flex items-center gap-1">
                <Input {...control} className="min-w-0 flex-1" mono value={space.slug} readOnly disabled onChange={() => {}} />
                <Button size="sm" variant="secondary" tone="quiet" compact aria-label={t('general.copySlug')} title={t('general.copySlug')}
                  onClick={() => void copySlug(space.slug)}>
                  <Copy size={14} aria-hidden />
                </Button>
              </div>
            )}
          </Row>
          <Divider />
          <Row anchor="prefix" label={t('general.prefix')} align="end" hint={t('general.prefixHint', { prefix: space.issue_prefix })}>
            {() => (
              <span className="flex items-center gap-3 sm:pt-1">
                <code className="font-mono text-13 text-[var(--text-primary)]">
                  {space.issue_prefix}
                </code>
                {canManage && (
                  <Button size="sm" variant="secondary" disabled={busy !== null} onClick={() => setPrefixOpen(true)}>
                    {t('general.prefixChange')}
                  </Button>
                )}
              </span>
            )}
          </Row>
        </div>
        <PrefixDialog open={prefixOpen} current={space.issue_prefix} onOpenChange={setPrefixOpen} onSubmit={savePrefix} />
      </section>

      <section className="flex flex-col gap-3" aria-label={t('general.dangerZone')}>
        <h3 className={cn(SETTINGS_SECTION_TITLE_CLASS, 'flex items-center gap-2')}>
          <LogOut size={15} strokeWidth={1.8} aria-hidden className="text-[var(--text-secondary)]" />
          {t('general.dangerZone')}
        </h3>
        <div className={SETTINGS_CARD_CLASS}>
          <div className={SETTINGS_ROW_CLASS}>
            <div className="min-w-0 flex-1">
              <div className={SETTINGS_ROW_LABEL_CLASS}>{t('general.leaveTitle')}</div>
              <p className={cn(SETTINGS_ROW_HINT_CLASS, 'mt-1')}>
                {soleOwner ? t('general.leaveSoleOwner') : t('general.leaveDesc')}
              </p>
            </div>
            {/* 照 Multica：离开是普通次级按钮；唯一所有者不能离开时整个变成灰底灰字（默认的半透明白底看着还能点），
                悬停写原因（禁用的按钮收不到悬停，提示挂在外层） */}
            <span title={soleOwner ? t('general.leaveSoleOwner') : undefined} className="shrink-0">
              <Button variant="secondary" disabled={soleOwner || busy !== null} loading={busy === 'leave'}
                className={cn(soleOwner && 'disabled:opacity-100 [--button-face-bg:var(--surface-chip)] [--button-face-border:transparent] text-[var(--text-tertiary)]')}
                onClick={() => void leave()}>
                {t('general.leaveButton')}
              </Button>
            </span>
          </div>
          {isOwner && (
            <>
              <Divider />
              <div className={SETTINGS_ROW_CLASS}>
                <div className="min-w-0 flex-1">
                  <div className="text-13 font-medium text-[var(--error-fg)]">{t('general.deleteTitle')}</div>
                  <p className={cn(SETTINGS_ROW_HINT_CLASS, 'mt-1')}>{t('general.deleteDesc')}</p>
                </div>
                {/* 实心红底白字：浅粉底粉字对比度不够 */}
                <Button variant="secondary" tone="danger-solid" disabled={busy !== null} loading={busy === 'delete'}
                  onClick={() => void remove()}>
                  {t('general.deleteButton')}
                </Button>
              </div>
            </>
          )}
        </div>
      </section>
    </div>
  );
}
