/**
 * 项目看板工具栏的「工作流」菜单（照 Multica project-workflow-menu）：「查看完整流程」打开右侧面板，列出每一列交给谁，
 * 点开一列就是和看板列头同一张交接表单（能改这个工作流的人才能改：owner/admin 和它的 owner）；owner/admin 和身为项目负责人的成员还有「切换工作流」，
 * owner/admin 再有「管理工作流…」。工作流本身在设置里建。
 *
*   <ProjectWorkflowMenu spaceId={spaceId} data={data} workflow={workflow} project={project} isAdmin canEditFlow canManageProject canManage />
 */
import * as Dialog from '@radix-ui/react-dialog';
import { ChevronDown, ChevronRight, ListTree, Settings, Workflow as WorkflowIcon, X } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';

import { TeamTip } from '../components/TeamTip';
import { ActorAvatar } from '../avatar/ActorAvatar';
import { teamPath } from '../nav';
import { HandoffForm, useHandlerName } from './ColumnHandoff';
import { NEVER_HANDS_OFF, stepHandlerActor, type TeamProjectLite, type Workflow } from './model';
import { StatusLabel } from './parts';
import { useProjectWorkflowSwitch, WorkflowChoiceItems } from './ProjectWorkflowRow';
import type { WorkflowData } from './useWorkflowData';

export function ProjectWorkflowMenu({
  spaceId,
  data,
  workflow,
  project,
  isAdmin,
  canEditFlow,
  canManageProject,
  canManage,
  compact,
}: {
  spaceId: string;
  data: WorkflowData;
  workflow: Workflow;
  project: TeamProjectLite;
  /** 空间 owner / admin：能进「管理工作流」 */
  isAdmin: boolean;
  /** 能改这个工作流（owner/admin 或它的 owner）：流程面板里的交接表单可改 */
  canEditFlow: boolean;
  /** 能为这个项目单独复制一份（owner/admin 或项目负责人） */
  canManageProject: boolean;
  /** owner/admin 或身为项目负责人的成员：能切换工作流 */
  canManage: boolean;
  /** 工具栏放不下时只留图标 */
  compact?: boolean;
}) {
  const { t } = useTranslation('teamWorkflows');
  const navigate = useNavigate();
  const { choose, busy, dialog } = useProjectWorkflowSwitch(project, data);
  const [flowOpen, setFlowOpen] = useState(false);
  const name = workflow.is_default ? t('defaultName') : workflow.name;

  return (
    <>
      <DropdownMenu>
        <TeamTip text={compact ? name : null}>
          <DropdownMenuTrigger asChild disabled={busy}>
            <button
              type="button"
              aria-label={`${t('project.label')}：${name}`}
              className="flex h-7 min-w-0 shrink-0 items-center gap-1 rounded-md px-2 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
            >
              <WorkflowIcon aria-hidden className="h-3.5 w-3.5 shrink-0" />
              {!compact && <span className="max-w-40 truncate">{name}</span>}
              <ChevronDown aria-hidden className="h-3 w-3 text-[var(--text-tertiary)]" />
            </button>
          </DropdownMenuTrigger>
        </TeamTip>
        <DropdownMenuContent align="end" className="z-[10001] w-64">
          <DropdownMenuItem onSelect={() => setFlowOpen(true)}>
            <ListTree aria-hidden size={14} className="mr-2" />
            {t('menu.viewFlow')}
          </DropdownMenuItem>
          {canManage && (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <WorkflowIcon aria-hidden size={14} className="mr-2" />
                {t('menu.switch')}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="z-[10001] w-80">
                <DropdownMenuLabel>{t('project.pickerTitle')}</DropdownMenuLabel>
                <WorkflowChoiceItems data={data} currentId={workflow.id} onChoose={(w) => void choose(w)} />
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          )}
          {isAdmin && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => navigate(`${teamPath(spaceId, 'settings')}?tab=workflows`)}>
                <Settings aria-hidden size={14} className="mr-2" />
                {t('project.manage')}
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {dialog}
      <WorkflowFlowPanel open={flowOpen} onOpenChange={setFlowOpen} data={data} workflow={workflow} project={project}
        canEdit={canEditFlow} canManageProject={canManageProject} />
    </>
  );
}

/** 整条流程（照 Multica WorkflowFlowSheet）：右侧面板，每一列一行，交给谁；能交接的列点开就是交接表单。 */
export function WorkflowFlowPanel({
  open,
  onOpenChange,
  data,
  workflow,
  project,
  canEdit,
  canManageProject,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  data: WorkflowData;
  workflow: Workflow;
  project: TeamProjectLite;
  canEdit: boolean;
  canManageProject: boolean;
}) {
  const { t } = useTranslation('teamWorkflows');
  const handlerName = useHandlerName(data, project);
  const [expanded, setExpanded] = useState<string | null>(null);
  const usedBy = workflow.project_ids.length;
  const name = workflow.is_default ? t('defaultName') : workflow.name;

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="fixed inset-y-0 right-0 z-[10000] flex w-[440px] max-w-[calc(100vw-32px)] flex-col gap-4 overflow-y-auto border-l border-[var(--border-default)] bg-[var(--surface)] p-5 shadow-lg"
          style={WINDOW_NO_DRAG_STYLE}
        >
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1">
              <Dialog.Title className="text-base font-medium">{t('flow.title', { workflow: name })}</Dialog.Title>
              <Dialog.Description className="mt-1 text-13 text-muted-foreground">
                {usedBy > 1 ? t('flow.scopeShared', { count: usedBy }) : t('flow.scopeOwn')}
              </Dialog.Description>
            </div>
            <Dialog.Close aria-label={t('common.close')}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)]">
              <X aria-hidden size={15} />
            </Dialog.Close>
          </div>
          <ol className="flex flex-col gap-1.5">
            {workflow.steps.map((step) => {
              const key = step.status_key;
              const accepts = !NEVER_HANDS_OFF.includes(key);
              const label = handlerName(step);
              const actor = stepHandlerActor(step, project);
              const isOpen = expanded === key && accepts;
              return (
                <li key={key} data-flow-step={key}
                  className={cn('rounded-lg border border-[var(--border-default)]', isOpen && 'bg-[var(--surface-elevated)]')}>
                  <button type="button" disabled={!accepts} aria-expanded={isOpen}
                    onClick={() => setExpanded((cur) => (cur === key ? null : key))}
                    className="flex w-full items-center gap-2 px-3 py-2 text-left text-13 disabled:cursor-default">
                    <span className="min-w-0 flex-1 font-medium"><StatusLabel statusKey={key} statusOf={data.statusOf} /></span>
                    {label ? (
                      <span className="flex min-w-0 items-center gap-1 text-12 text-muted-foreground">
                        {actor && <ActorAvatar name={data.actorName(actor.type, actor.id)} type={actor.type} id={actor.id} size="xs" />}
                        <span className="truncate">{label}</span>
                      </span>
                    ) : (
                      <span className="text-12 text-muted-foreground">{accepts ? t('handler.none') : t('flow.noHandoffHere')}</span>
                    )}
                    {accepts && (
                      <ChevronRight aria-hidden size={14}
                        className={cn('shrink-0 text-muted-foreground transition-transform', isOpen && 'rotate-90')} />
                    )}
                  </button>
                  {isOpen && (
                    <div className="border-t border-[var(--border-default)] px-3 py-3">
                      <HandoffForm data={data} workflow={workflow} statusKey={key} project={project} canEdit={canEdit}
                        canManageProject={canManageProject} />
                    </div>
                  )}
                </li>
              );
            })}
          </ol>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
