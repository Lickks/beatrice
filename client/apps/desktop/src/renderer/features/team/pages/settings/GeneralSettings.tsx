/**
 * 设置·通用（照 Multica workspace-tab）：图标、名称、描述、上下文、URL（只读）、任务前缀；
 * owner/admin 可改，member 只读。危险区：离开（最后一个 owner 不能离开）、删除（仅 owner，输入名称确认）。
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { FormField } from '@/components/ui/form-field';
import { Input, Textarea } from '@/components/ui/input';
import { toast } from '@/lib/toast';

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

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-4">
      <h2 className="text-sm font-medium">{title}</h2>
      {children}
    </section>
  );
}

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
    <div className="mx-auto flex max-w-2xl flex-col gap-8 p-6">
      <Section title={t('general.title')}>
        {!canManage && <p className="text-13 text-muted-foreground">{t('general.readOnly')}</p>}
        <FormField label={t('general.icon')} hint={t('general.iconHint')}>
          {(control) => (
            <Input {...control} className="w-24" value={draft.icon} maxLength={16} disabled={!canManage}
              placeholder={space.name.slice(0, 1).toUpperCase()} onChange={(icon) => set({ icon })} />
          )}
        </FormField>
        <FormField label={t('general.name')}>
          {(control) => (
            <Input {...control} value={draft.name} maxLength={128} disabled={!canManage}
              onChange={(name) => set({ name })} />
          )}
        </FormField>
        <FormField label={t('general.description')}>
          {(control) => (
            <Textarea {...control} rows={2} value={draft.description} disabled={!canManage}
              placeholder={t('general.descriptionPlaceholder')} onChange={(description) => set({ description })} />
          )}
        </FormField>
        <FormField label={t('general.context')} hint={t('general.contextHint')}>
          {(control) => (
            <Textarea {...control} rows={5} value={draft.context} disabled={!canManage}
              placeholder={t('general.contextPlaceholder')} onChange={(context) => set({ context })} />
          )}
        </FormField>
        <FormField label={t('general.slug')} hint={t('general.slugHint')}>
          {(control) => <Input {...control} mono value={space.slug} readOnly disabled onChange={() => {}} />}
        </FormField>
        <FormField
          label={t('general.prefix')}
          hint={prefixChanged
            ? t('general.prefixWarning', { old: original.issue_prefix, next: draft.issue_prefix })
            : t('general.prefixHint', { prefix: draft.issue_prefix || original.issue_prefix })}
        >
          {(control) => (
            <Input {...control} mono className="w-40" value={draft.issue_prefix} disabled={!canManage}
              onChange={(v) => set({ issue_prefix: normalizePrefix(v) })} />
          )}
        </FormField>
        {canManage && (
          <div className="flex justify-end gap-2">
            <Button variant="secondary" disabled={!dirty || busy !== null} onClick={() => setDraft(original)}>
              {t('common.cancel')}
            </Button>
            <Button variant="primary" disabled={!dirty || !valid || busy !== null} loading={busy === 'save'}
              onClick={() => void save()}>
              {t('general.save')}
            </Button>
          </div>
        )}
      </Section>

      <Section title={t('general.dangerZone')}>
        <div className="flex items-center gap-4 rounded-lg border border-[var(--border-default)] p-4">
          <div className="min-w-0 flex-1">
            <div className="text-13 font-medium">{t('general.leaveTitle')}</div>
            <p className="text-12 text-muted-foreground">
              {soleOwner ? t('general.leaveSoleOwner') : t('general.leaveDesc')}
            </p>
          </div>
          <Button variant="secondary" tone="danger" disabled={soleOwner || busy !== null} loading={busy === 'leave'}
            onClick={() => void leave()}>
            {t('general.leaveButton')}
          </Button>
        </div>
        {isOwner && (
          <div className="flex items-center gap-4 rounded-lg border border-[var(--border-default)] p-4">
            <div className="min-w-0 flex-1">
              <div className="text-13 font-medium">{t('general.deleteTitle')}</div>
              <p className="text-12 text-muted-foreground">{t('general.deleteDesc')}</p>
            </div>
            <Button variant="secondary" tone="danger-solid" disabled={busy !== null} loading={busy === 'delete'}
              onClick={() => void remove()}>
              {t('general.deleteButton')}
            </Button>
          </div>
        )}
      </Section>
    </div>
  );
}
