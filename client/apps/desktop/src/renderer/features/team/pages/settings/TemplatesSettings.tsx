/**
 * 设置·团队模板：把本团队空间调好的数字员工、Skills、小队、项目、自动化、目标发布到全公司模板库（owner / admin），
 * 浏览模板库、把模板装进本团队空间（owner / admin），撤回自己发布的（二次确认）。
 * 从「新建团队空间 → 从模板安装」进来时带 `?install=pick`，直接打开安装（先挑模板）。
 * 模板库收到 `template:published|withdrawn` 时重取。
 */
import { Upload } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';

import { SETTINGS_SECTION_TITLE_CLASS } from '@/components/settings/settingsRowClasses';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import { decodeTeamError } from '../../api';
import { useTeamSpaceId } from '../../nav';
import { useSpace } from '../../spaces/useSpace';
import { InstallDialog } from '../../templates/InstallDialog';
import { canManageSpace, canWithdraw, templatesApi, useTemplates, type TeamTemplate } from '../../templates/model';
import { PublishDialog } from '../../templates/PublishDialog';
import { TemplateCard } from '../../templates/TemplateCard';

export function TemplatesSettings() {
  const { t } = useTranslation('teamTemplates');
  const spaceId = useTeamSpaceId();
  const { space, myId } = useSpace(spaceId);
  const { templates, loading, refresh } = useTemplates();
  const { confirm } = useConfirmDialog();
  const [params, setParams] = useSearchParams();
  const [publishOpen, setPublishOpen] = useState(false);
  const [installing, setInstalling] = useState<TeamTemplate | null>(null);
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
    <div className="flex flex-col gap-6">
      <p className="-mt-2 text-13 text-[var(--text-secondary)]">{t('settings.description')}</p>

      {canManage && (
        <section className="flex flex-col gap-3">
          <div className="flex min-h-8 items-center gap-2">
            <h3 className={cn(SETTINGS_SECTION_TITLE_CLASS, 'flex-1')}>{t('publish.section')}</h3>
            <Button size="sm" variant="cta" onClick={() => setPublishOpen(true)}>
              <Upload size={13} aria-hidden />
              {t('publish.open')}
            </Button>
          </div>
          <p className="text-13 text-[var(--text-secondary)]">{t('publish.sectionHint')}</p>
        </section>
      )}

      <section className="flex flex-col gap-3" aria-label={t('library.title')}>
        <h3 className={SETTINGS_SECTION_TITLE_CLASS}>{t('library.title')}</h3>
        {!canManage && space && <p className="text-13 text-[var(--text-secondary)]">{t('library.installNeedsAdmin')}</p>}
        {loading ? (
          <p className="text-13 text-[var(--text-secondary)]">{t('loading')}</p>
        ) : templates.length === 0 ? (
          <p className="text-13 text-[var(--text-secondary)]">{t('library.empty')}</p>
        ) : (
          <div className="flex flex-col gap-2">
            {templates.map((tpl) => (
              <TemplateCard
                key={tpl.id}
                template={tpl}
                actions={
                  <>
                    {canWithdraw(tpl, myId) && (
                      <Button size="sm" variant="secondary" tone="danger" onClick={() => void withdraw(tpl)}>
                        {t('library.withdraw')}
                      </Button>
                    )}
                    {canManage && (
                      <Button size="sm" variant="secondary" onClick={() => setInstalling(tpl)}>
                        {t('library.install')}
                      </Button>
                    )}
                  </>
                }
              />
            ))}
          </div>
        )}
      </section>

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
    </div>
  );
}
