/**
 * 设置·通用（照 Multica workspace-tab）：「空间信息」一张卡片分行放图标、名称、描述、上下文、URL（只读）、任务前缀，
 * 左边名称和说明、右边控件；改了才能「保存」（深色主按钮）/「取消」。
 * owner/admin 可改，member 只读。危险区：离开（最后一个 owner 不能离开）、删除（仅 owner，输入名称确认）。
 */
import { LogOut } from 'lucide-react';
import { useEffect, useId, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import {
  SETTINGS_CARD_CLASS,
  SETTINGS_ROW_CLASS,
  SETTINGS_ROW_DIVIDER_CLASS,
  SETTINGS_ROW_HINT_CLASS,
  SETTINGS_ROW_LABEL_CLASS,
  SETTINGS_SECTION_TITLE_CLASS,
} from '@/components/settings/settingsRowClasses';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Input, Textarea } from '@/components/ui/input';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { teamApi } from '../../api';
import { commentDrafts } from '../../comments/drafts';
import { useTeamSpaceId } from '../../nav';
import { normalizePrefix, spaceErrorText } from '../../spaces/spaceForm';
import { useSpace, type SpaceDetail } from '../../spaces/useSpace';

type Draft = Pick<SpaceDetail, 'icon' | 'name' | 'description' | 'context' | 'issue_prefix'>;

const draftOf = (s: SpaceDetail): Draft => ({
  icon: s.icon ?? '',
  name: s.name,
  description: s.description ?? '',
  context: s.context ?? '',
  issue_prefix: s.issue_prefix,
});

/** 卡片里的一行：左边名称和说明，右边控件（照 Solo 设置卡片行和 Multica Workspace details）。 */
function Row({
  label,
  hint,
  align = 'stretch',
  children,
}: {
  label: string;
  hint?: ReactNode;
  /** end：短控件（图标、前缀）靠右，不拉满 */
  align?: 'stretch' | 'end';
  children: (control: { id: string; 'aria-describedby'?: string }) => ReactNode;
}) {
  const id = useId();
  return (
    <div className="grid items-start gap-2 px-4 py-4 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] sm:gap-6">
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

export function GeneralSettings() {
  const { t } = useTranslation('teamSpaces');
  const navigate = useNavigate();
  const { confirm } = useConfirmDialog();
  const spaceId = useTeamSpaceId();
  const { space, members, refresh } = useSpace(spaceId);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState<'save' | 'leave' | 'delete' | null>(null);

  // 远端变了（自己保存或别人改）就以远端为准
  useEffect(() => {
    if (space) setDraft(draftOf(space));
  }, [space]);

  if (!space || !draft) return null;

  const canManage = space.role === 'owner' || space.role === 'admin';
  const isOwner = space.role === 'owner';
  const soleOwner = isOwner && members.filter((m) => m.role === 'owner').length <= 1;
  const original = draftOf(space);
  const dirty = (Object.keys(draft) as (keyof Draft)[]).some((k) => draft[k] !== original[k]);
  const prefixChanged = draft.issue_prefix !== original.issue_prefix && draft.issue_prefix !== '';
  const valid = draft.name.trim() !== '' && draft.issue_prefix !== '';
  const set = (patch: Partial<Draft>) => setDraft({ ...draft, ...patch });

  const save = async () => {
    setBusy('save');
    try {
      await teamApi.patch(`/team/v1/spaces/${encodeURIComponent(spaceId)}`, { ...draft, name: draft.name.trim() });
      toast.success(t('general.saved'));
      refresh();
    } catch (error) {
      toast.error(spaceErrorText(t, error));
    } finally {
      setBusy(null);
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
    <div className="flex flex-col gap-8">
      <section className="flex flex-col gap-3" aria-label={t('general.details')}>
        <h3 className={SETTINGS_SECTION_TITLE_CLASS}>{t('general.details')}</h3>
        {!canManage && <p className="text-13 text-[var(--text-secondary)]">{t('general.readOnly')}</p>}
        <div className={SETTINGS_CARD_CLASS}>
          <Row label={t('general.icon')} hint={t('general.iconHint')} align="end">
            {(control) => (
              <Input {...control} className="w-24" value={draft.icon} maxLength={16} disabled={!canManage}
                placeholder={space.name.slice(0, 1).toUpperCase()} onChange={(icon) => set({ icon })} />
            )}
          </Row>
          <Divider />
          <Row label={t('general.name')}>
            {(control) => (
              <Input {...control} value={draft.name} maxLength={128} disabled={!canManage}
                onChange={(name) => set({ name })} />
            )}
          </Row>
          <Divider />
          <Row label={t('general.description')}>
            {(control) => (
              <Textarea {...control} rows={2} value={draft.description} disabled={!canManage}
                placeholder={t('general.descriptionPlaceholder')} onChange={(description) => set({ description })} />
            )}
          </Row>
          <Divider />
          <Row label={t('general.context')} hint={t('general.contextHint')}>
            {(control) => (
              <Textarea {...control} rows={5} value={draft.context} disabled={!canManage}
                placeholder={t('general.contextPlaceholder')} onChange={(context) => set({ context })} />
            )}
          </Row>
          <Divider />
          <Row label={t('general.slug')} hint={t('general.slugHint')}>
            {(control) => <Input {...control} mono value={space.slug} readOnly disabled onChange={() => {}} />}
          </Row>
          <Divider />
          <Row
            label={t('general.prefix')}
            align="end"
            hint={prefixChanged
              ? t('general.prefixWarning', { old: original.issue_prefix, next: draft.issue_prefix })
              : t('general.prefixHint', { prefix: draft.issue_prefix || original.issue_prefix })}
          >
            {(control) => (
              <Input {...control} mono className="w-40" value={draft.issue_prefix} disabled={!canManage}
                onChange={(v) => set({ issue_prefix: normalizePrefix(v) })} />
            )}
          </Row>
          {canManage && (
            <>
              <Divider />
              <div className="flex justify-end gap-2 px-4 py-3">
                <Button variant="secondary" disabled={!dirty || busy !== null} onClick={() => setDraft(original)}>
                  {t('common.cancel')}
                </Button>
                <Button variant="cta" disabled={!dirty || !valid || busy !== null} loading={busy === 'save'}
                  onClick={() => void save()}>
                  {t('general.save')}
                </Button>
              </div>
            </>
          )}
        </div>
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
            {/* 照 Multica：离开是普通次级按钮，不能离开时就是灰的，不再红字像能点 */}
            <Button variant="secondary" disabled={soleOwner || busy !== null} loading={busy === 'leave'}
              onClick={() => void leave()}>
              {t('general.leaveButton')}
            </Button>
          </div>
          {isOwner && (
            <>
              <Divider />
              <div className={SETTINGS_ROW_CLASS}>
                <div className="min-w-0 flex-1">
                  <div className="text-13 font-medium text-[var(--error-fg)]">{t('general.deleteTitle')}</div>
                  <p className={cn(SETTINGS_ROW_HINT_CLASS, 'mt-1')}>{t('general.deleteDesc')}</p>
                </div>
                <Button variant="secondary" tone="danger-surface" disabled={busy !== null} loading={busy === 'delete'}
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
