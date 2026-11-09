/**
 * 项目详情右栏的资源区：列出资源（标题 = 名称或仓库名 / 目录名、类型、完整地址、模式徽标），添加、编辑、移除（照 Multica 点了直接移除、不确认，提示「已移除资源」）。
 * 共享文件夹和 Git 仓库的卡片上有「浏览文件」，进项目文件页并选中这个资源。移除共享文件夹会连同里面的文件一起删，先确认。
 * 某个资源导致运行在准备工作环境时失败（近似判断见 resourceFailure），卡片标红并在底部写「最近一次拉取失败：原因」和「编辑」；
 * 编辑对话框里把出问题的字段标红。给了 focus 就把那张卡滚到可视区中间、描一圈边闪 2 秒（从「N 条任务运行失败」跳过来）。
 */
import { AlertCircle, FolderOpen, Pencil, Plus, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';

import { TeamTip } from '../components/TeamTip';
import { teamApi } from '../api';
import { revealBottom } from '../components/scrollFollow';
import { teamPath } from '../nav';
import { SidebarSectionHeader } from '../issues/detail/SidebarSectionHeader';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

import type { TeamRun } from '../issues/types';
import { WrapPath } from './controls';
import { type ResourceInput, type TeamProjectResource, isGit, isShared, resourceFailure, resourceTitle, runErrorDetail } from './model';
import { ModeBadge, ResourceDialog, resourceSummary } from './ResourceDialog';

export function ResourcesSection({
  spaceId,
  projectId,
  resources,
  failedRuns,
  focus,
  onChanged,
  onError,
}: {
  spaceId: string;
  projectId: string;
  resources: TeamProjectResource[];
  /** 项目里各任务最近一次失败的运行 */
  failedRuns: TeamRun[];
  /** 要定位的资源；n 变了就再定位一次；edit 时直接打开它的编辑弹窗 */
  focus?: { id: string; n: number; edit?: boolean } | null;
  onChanged: () => void;
  onError: (message: string) => void;
}) {
  const { t } = useTranslation('teamProjects');
  const navigate = useNavigate();
  const confirm = useOptionalConfirmDialog();
  const [editing, setEditing] = useState<TeamProjectResource | null>(null);
  const [adding, setAdding] = useState(false);
  const focusRef = useRef<HTMLLIElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const [open, setOpen] = useState(true);
  // 收起时被「N 条任务运行失败」点过来：先展开，等那张卡挂上再滚过去
  const scrollPending = useRef(false);
  useEffect(() => {
    if (!focus) return;
    if (focus.edit) setEditing(resources.find((r) => r.id === focus.id) ?? null);
    scrollPending.current = true;
    setOpen(true);
    setFlash(focus.id);
    const h = setTimeout(() => setFlash(null), 2000);
    return () => clearTimeout(h);
  }, [focus?.n]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (scrollPending.current && focusRef.current) {
      scrollPending.current = false;
      focusRef.current.scrollIntoView?.({ block: 'center' });
    }
  });

  const save = async (input: ResourceInput) => {
    if (editing && editing.kind === input.kind) {
      await teamApi.patch(`/team/v1/project-resources/${editing.id}`, { ref: input.ref, label: input.label ?? '' });
    } else {
      // 服务端不让改 AWB / SSH：编辑时跨类就先加新的、再删旧的（加失败旧的还在）
      await teamApi.post(`/team/v1/projects/${projectId}/resources`, input);
      if (editing) {
        // 新的已经加上：删旧的失败也要刷新并关弹窗（再点保存会重复添加），只提示旧项要手动删
        await teamApi.del(`/team/v1/project-resources/${editing.id}`).catch(() => toast.error(t('resource.replaceDeleteFailed')));
      }
    }
    onChanged();
    if (!editing) revealBottom(() => list.current, undefined, true);
  };

  const [removing, setRemoving] = useState<string | null>(null);
  const remove = async (res: TeamProjectResource) => {
    if (removing) return;
    if (isShared(res) && confirm) {
      const ok = await confirm.confirm({
        title: t('resource.removeSharedTitle'),
        description: t('resource.removeSharedDesc'),
        confirmText: t('resource.remove'),
        confirmVariant: 'destructive',
      });
      if (!ok) return;
    }
    setRemoving(res.id);
    await teamApi
      .del(`/team/v1/project-resources/${res.id}`)
      .then(() => {
        toast.success(t('resource.removed'));
        onChanged();
      })
      .catch((e: Error) => onError(e.message))
      .finally(() => setRemoving(null));
  };

  return (
    <section>
      <SidebarSectionHeader
        title={t('resource.title')}
        open={open}
        onToggle={() => setOpen(!open)}
        actions={
          <Button variant="secondary" size="xs" compact onClick={() => setAdding(true)}>
            <Plus size={12} /> {t('resource.add')}
          </Button>
        }
      />
      {open && resources.length === 0 && <p className="pl-2 text-xs text-[var(--text-secondary)]">{t('resource.none')}</p>}
      <ul ref={list} className={cn('space-y-2 pl-2', !open && 'hidden')}>
        {resources.map((res) => {
          const { kind, detail } = resourceSummary(res, t);
          const title = resourceTitle(res) || kind;
          const failure = resourceFailure(res, failedRuns);
          return (
            <li
              key={res.id}
              ref={res.id === focus?.id ? focusRef : undefined}
              className={cn(
                'group/res rounded-lg border px-2.5 py-2 transition-shadow',
                failure ? 'border-[color-mix(in_srgb,var(--error-fg)_45%,transparent)]' : 'border-[var(--border-default)]',
                flash === res.id && 'ring-2 ring-[color-mix(in_srgb,var(--error-fg)_45%,transparent)]',
              )}
              data-testid="project-resource"
            >
              <div className="flex items-center gap-1.5">
                <span className="min-w-0 flex-1 truncate text-sm font-medium" title={title}>
                  {title}
                </span>
                {(isShared(res) || isGit(res)) && (
                  <TeamTip text={t('resource.browse')}>
                    <button
                      type="button"
                      aria-label={t('resource.browse')}
                      className="rounded p-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
                      onClick={() => navigate(teamPath(spaceId, `projects/${projectId}/files?resource=${res.id}`))}
                    >
                      <FolderOpen size={12} />
                    </button>
                  </TeamTip>
                )}
                <TeamTip text={t('resource.edit')}>
                  <button
                    type="button"
                    aria-label={t('resource.edit')}
                    className="rounded p-1 text-[var(--text-secondary)] opacity-0 transition-opacity hover:bg-[var(--surface-hover)] focus-visible:opacity-100 group-hover/res:opacity-100"
                    onClick={() => setEditing(res)}
                  >
                    <Pencil size={12} />
                  </button>
                </TeamTip>
                <TeamTip text={t('resource.remove')}>
                  <button
                    type="button"
                    aria-label={t('resource.remove')}
                    disabled={removing !== null}
                    className="rounded p-1 text-[var(--text-secondary)] opacity-0 transition-opacity hover:bg-[var(--surface-hover)] focus-visible:opacity-100 group-hover/res:opacity-100"
                    onClick={() => void remove(res)}
                  >
                    <Trash2 size={12} />
                  </button>
                </TeamTip>
              </div>
              {/* 首行只放名称和操作，类型、模式和地址排在第二行（地址太长就接着往下折） */}
              <div className="mt-1 text-xs leading-5 text-[var(--text-secondary)]">
                {title !== kind && <span className="mr-1.5">{kind}</span>}
                <span className="mr-1.5 inline-flex align-middle">
                  <ModeBadge input={res} />
                </span>
                {detail && detail !== title && <WrapPath text={detail} className="inline font-mono" />}
              </div>
              {failure && (
                <div className="mt-1.5 flex items-start gap-1 text-xs text-[var(--error-fg)]" data-testid="resource-failure">
                  <AlertCircle size={12} className="mt-0.5 shrink-0" />
                  <TeamTip text={failure.error}>
                    <span className="min-w-0 flex-1">{t('resource.lastFailure', { reason: runErrorDetail(failure.error, t) })}</span>
                  </TeamTip>
                  <button type="button" className="shrink-0 font-medium hover:underline" onClick={() => setEditing(res)}>
                    {t('action.edit')}
                  </button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      <ResourceDialog open={adding} onOpenChange={setAdding} spaceId={spaceId} onSubmit={save} />
      <ResourceDialog
        open={editing !== null}
        onOpenChange={(open) => !open && setEditing(null)}
        spaceId={spaceId}
        initial={editing ?? undefined}
        failure={editing ? resourceFailure(editing, failedRuns) : undefined}
        onSubmit={save}
      />
    </section>
  );
}
