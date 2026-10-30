/**
 * 新建团队空间（照 Multica 新建工作区）：名称、URL slug（按名称生成、可改、建后不可改）、
 * 任务前缀（按 slug 推导、可改）。切换器里点「新建团队空间」打开；建好后调 onCreated，
 * 切换器负责刷新列表并切到新空间。勾了「建好后从模板安装」时 onCreated 的第二个参数为 true，
 * 切换器直接打开新空间设置·团队模板里的安装流程。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';

import { teamApi, decodeTeamError } from '../api';
import { MAX_SLUG, SLUG_RE, nameToSlug, slugDropsChars, normalizePrefix, prefixFromSlug, spaceErrorText } from '../spaces/spaceForm';
import type { TeamSpace } from '../useTeamSpaces';

export function CreateSpaceDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (space: TeamSpace, fromTemplate: boolean) => void;
}) {
  const { t, i18n } = useTranslation('teamSpaces');
  const { t: tt } = useTranslation('teamTemplates');
  const [fromTemplate, setFromTemplate] = useState(false);
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [prefix, setPrefix] = useState('');
  const slugTouched = useRef(false);
  const prefixTouched = useRef(false);
  const [busy, setBusy] = useState(false);
  const [slugServerError, setSlugServerError] = useState('');
  const [prefixServerError, setPrefixServerError] = useState('');
  const [formError, setFormError] = useState('');

  const reset = () => {
    setName('');
    setSlug('');
    setPrefix('');
    slugTouched.current = false;
    prefixTouched.current = false;
    setSlugServerError('');
    setPrefixServerError('');
    setFormError('');
    setFromTemplate(false);
  };

  const applySlug = (value: string) => {
    setSlug(value);
    setSlugServerError('');
    if (!prefixTouched.current) setPrefix(prefixFromSlug(value));
  };

  const slugError = slug && !SLUG_RE.test(slug) ? t('errors.team_slug_invalid') : slugServerError;
  const canSubmit = !busy && name.trim() !== '' && slug !== '' && !slugError && prefix !== '';
  // 自动生成的 URL 丢掉了名称里转不成拼音的字符（表情、日文假名），没手改过就提醒用户确认；中文名转拼音不算丢
  const slugNeedsReview = !slugTouched.current && slugDropsChars(name, i18n.language);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canSubmit) return;
    setBusy(true);
    setFormError('');
    try {
      const space = await teamApi.post<TeamSpace>('/team/v1/spaces', {
        name: name.trim(),
        slug,
        issue_prefix: prefix,
      });
      const install = fromTemplate;
      reset();
      onOpenChange(false);
      onCreated(space, install);
    } catch (error) {
      const code = decodeTeamError(error).code;
      const text = spaceErrorText(t, error);
      if (code.startsWith('team_slug_')) setSlugServerError(text);
      else if (code === 'team_prefix_invalid') setPrefixServerError(text);
      else setFormError(text);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) reset();
        onOpenChange(next);
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-0 z-[10000] m-auto h-fit w-[440px] max-w-[calc(100vw-32px)] p-5"
          style={WINDOW_NO_DRAG_STYLE}
          aria-describedby={undefined}
        >
          <Dialog.Title className="text-lg font-medium">{t('create.title')}</Dialog.Title>
          <form className="mt-4 flex flex-col gap-4" onSubmit={submit}>
            <FormField label={t('create.name')}>
              {(control) => (
                <Input
                  {...control}
                  autoFocus
                  value={name}
                  maxLength={128}
                  placeholder={t('create.namePlaceholder')}
                  onChange={(value) => {
                    setName(value);
                    if (!slugTouched.current) applySlug(nameToSlug(value, i18n.language));
                  }}
                />
              )}
            </FormField>
            <FormField
              label={t('create.slug')}
              hint={
                slugNeedsReview ? (
                  <span className="text-[var(--warning-fg)]">{t('create.slugNeedsReview')}</span>
                ) : (
                  t('create.slugHint')
                )
              }
              error={slugError || undefined}
            >
              {(control) => (
                <div className="relative">
                  {/* 固定前缀提示这是地址的一段（照 Multica 的 host/ 前缀） */}
                  <span
                    aria-hidden
                    className="pointer-events-none absolute inset-y-0 left-[var(--space-input-lg)] z-[1] flex items-center text-14 text-[var(--text-tertiary)]"
                  >
                    team/
                  </span>
                  <Input
                    {...control}
                    inputClassName="pl-[calc(var(--space-input-lg)+5.5ch)]"
                    value={slug}
                    maxLength={MAX_SLUG}
                    placeholder="my-team"
                    onChange={(value) => {
                      slugTouched.current = true;
                      applySlug(value.trim().toLowerCase());
                    }}
                  />
                </div>
              )}
            </FormField>
            <FormField
              label={t('create.prefix')}
              hint={prefix ? t('create.prefixHint', { prefix }) : t('create.prefixRule')}
              error={prefixServerError || undefined}
            >
              {(control) => (
                <Input
                  {...control}
                  className="w-40"
                  value={prefix}
                  placeholder="ACME"
                  onChange={(value) => {
                    prefixTouched.current = true;
                    setPrefixServerError('');
                    setPrefix(normalizePrefix(value));
                  }}
                />
              )}
            </FormField>
            <label className="flex cursor-pointer items-start gap-2 text-13">
              <input type="checkbox" className="mt-0.5" checked={fromTemplate} onChange={(e) => setFromTemplate(e.target.checked)} />
              <span>
                <span className="block text-[var(--text-primary)]">{tt('createSpace.fromTemplate')}</span>
                <span className="block text-12 text-[var(--text-secondary)]">{tt('createSpace.fromTemplateHint')}</span>
              </span>
            </label>
            {formError && <p className="text-13 text-[var(--error-fg)]" role="alert">{formError}</p>}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="secondary" onClick={() => { reset(); onOpenChange(false); }}>
                {t('common.cancel')}
              </Button>
              <Button type="submit" variant="cta" disabled={!canSubmit} loading={busy}>
                {t('create.submit')}
              </Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
