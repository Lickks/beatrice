/**
 * 设置·团队模板：把本团队空间调好的数字员工、Skills、小队、项目、自动化、目标发布到全公司模板库（owner / admin），
 * 浏览模板库（多于 5 个时可以搜），点开一个模板从右侧滑出详情（和新建团队空间页同一份 `TemplateDetail`），
 * 详情底部把模板装进本团队空间（owner / admin）、撤回自己发布的（二次确认）。
 * 新建团队空间时模板没装上、点「去模板页继续」进来时带 `?install=pick`，直接打开安装（先挑模板）。
 * 模板库收到 `template:published|withdrawn` 时重取。
 */
import { Search, Upload } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';

import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { decodeTeamError } from '../../api';
import { LoadFailed } from '../../components/LoadStates';
import { useTeamSpaceId } from '../../nav';
import { useSpace } from '../../spaces/useSpace';
import { InstallDialog } from '../../templates/InstallDialog';
import { canManageSpace, canWithdraw, templatesApi, useTemplates, type TeamTemplate } from '../../templates/model';
import { PublishDialog } from '../../templates/PublishDialog';
import { SettingsSection, SettingsTab } from './SettingsLayout';
import { TemplateRow } from '../../templates/TemplateDetail';
import { TemplateDrawer } from '../../templates/TemplateDrawer';

export function TemplatesSettings() {
  const { t } = useTranslation('teamTemplates');
  const spaceId = useTeamSpaceId();
  const { space, myId } = useSpace(spaceId);
  const { templates, loading, loadError, refresh } = useTemplates();
  const { confirm } = useConfirmDialog();
  const [params, setParams] = useSearchParams();
  const [publishOpen, setPublishOpen] = useState(false);
  const [installing, setInstalling] = useState<TeamTemplate | null>(null);
  const [viewing, setViewing] = useState<TeamTemplate | null>(null);
  const [query, setQuery] = useState('');
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return templates;
    return templates.filter((tpl) =>
      [tpl.name, tpl.description, tpl.published_by_name, tpl.source_space_name].some((v) => v?.toLowerCase().includes(q)),
    );
  }, [templates, query]);
  const pickOpen = params.get('install') === 'pick';
  const canManage = canManageSpace(space?.role);

  const withdraw = async (tpl: TeamTemplate) => {
    const ok = await confirm({
      title: t('library.withdrawTitle', { name: tpl.name }),
      description: t('library.withdrawDesc'),
      confirmText: t('library.withdraw'),
      confirmVariant: 'destructive',
    });
    if (!ok) return;
    try {
      await templatesApi.withdraw(tpl.id);
      toast.success(t('library.withdrawn', { name: tpl.name }));
      setViewing(null);
      refresh();
    } catch (e) {
      toast.error(t(`errors.${decodeTeamError(e).code}`, { defaultValue: t('errors.generic') }));
    }
  };

  const closePick = () => {
    const next = new URLSearchParams(params);
    next.delete('install');
    setParams(next, { replace: true });
  };

  return (
    <SettingsTab description={t('settings.description')}>
      {canManage && (
        <SettingsSection
          title={t('publish.section')}
          description={t('publish.sectionHint')}
          action={
            <Button size="sm" variant="cta" onClick={() => setPublishOpen(true)}>
              <Upload size={13} aria-hidden />
              {t('publish.open')}
            </Button>
          }
        />
      )}

      <SettingsSection
        title={t('library.title')}
        description={t('library.description')}
        action={
          templates.length > 5 && (
            <div className="relative w-56">
              <Search size={13} aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 z-[1] -translate-y-1/2 text-[var(--text-tertiary)]" />
              <Input
                size="sm"
                inputClassName="pl-7"
                value={query}
                aria-label={t('library.search')}
                placeholder={t('library.search')}
                onChange={setQuery}
              />
            </div>
          )
        }
      >
        {loadError ? (
          <LoadFailed onRetry={refresh} />
        ) : loading ? (
          <p className="text-13 text-[var(--text-secondary)]">{t('loading')}</p>
        ) : templates.length === 0 ? (
          <p className="text-13 text-[var(--text-secondary)]">{t('library.empty')}</p>
        ) : shown.length === 0 ? (
          <p className="text-13 text-[var(--text-secondary)]">{t('library.noMatch')}</p>
        ) : (
          <div className={cn(SETTINGS_CARD_CLASS, 'gap-0.5 p-1.5')}>
            {shown.map((tpl) => (
              <TemplateRow key={tpl.id} template={tpl} detail aria-current={viewing?.id === tpl.id} onClick={() => setViewing(tpl)} />
            ))}
          </div>
        )}
      </SettingsSection>

      <TemplateDrawer
        template={viewing}
        onClose={() => setViewing(null)}
        hint={canManage ? t('detail.installHint') : t('detail.memberHint')}
        actions={
          viewing && (
            <>
              {canWithdraw(viewing, myId) && (
                <Button size="md" variant="secondary" tone="danger" onClick={() => void withdraw(viewing)}>
                  {t('library.withdraw')}
                </Button>
              )}
              {canManage && (
                <Button
                  size="md"
                  variant="cta"
                  onClick={() => {
                    setInstalling(viewing);
                    setViewing(null);
                  }}
                >
                  {t('library.install')}
                </Button>
              )}
            </>
          )
        }
      />

      {canManage && (
        <>
          <PublishDialog spaceId={spaceId} open={publishOpen} onOpenChange={setPublishOpen} onPublished={refresh} />
          <InstallDialog
            spaceId={spaceId}
            template={installing}
            open={!!installing || pickOpen}
            onOpenChange={(open) => {
              if (open) return;
              setInstalling(null);
              if (pickOpen) closePick();
            }}
          />
        </>
      )}
    </SettingsTab>
  );
}
