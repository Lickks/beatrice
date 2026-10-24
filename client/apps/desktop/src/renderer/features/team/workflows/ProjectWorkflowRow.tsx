/**
 * 项目属性「工作流」（照 Multica project-workflow-row）：owner/admin 和身为项目负责人的成员可以切换，
 * 其他人只读。选了别的工作流先预演，弹映射对话框（只给新工作流里没有的状态选目标）再提交；切换不交接、不起运行。
 *
 *   <ProjectWorkflowRow spaceId={spaceId} project={project} />
 */
import { Check, ChevronDown, Settings, Workflow as WorkflowIcon } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { toast } from '@/lib/toast';

import { teamApi } from '../api';
import { teamPath } from '../nav';
import { useSpace } from '../spaces/useSpace';
import { handsOff, projectWorkflow, type MappingPlan, type TeamProjectLite, type Workflow } from './model';
import { errorText } from './parts';
import { useWorkflowData } from './useWorkflowData';
import { WorkflowMappingDialog } from './WorkflowMappingDialog';

interface PendingSwitch {
  workflowId: string | null;
  name: string;
  plan: MappingPlan;
  targetKeys: string[];
}

export function ProjectWorkflowRow({ spaceId, project }: { spaceId: string; project: TeamProjectLite }) {
  const { t } = useTranslation('teamWorkflows');
  const navigate = useNavigate();
  const data = useWorkflowData(spaceId);
  const { space, members, myUsername } = useSpace(spaceId);
  const [pending, setPending] = useState<PendingSwitch | null>(null);
  const [busy, setBusy] = useState(false);

  const myId = members.find((m) => m.username === myUsername)?.user_id;
  const isAdmin = space?.role === 'owner' || space?.role === 'admin';
  const canManage = isAdmin || (project.lead_type === 'member' && !!myId && project.lead_id === myId);
  const current = projectWorkflow(data.workflows, project);
  const name = current ? (current.is_default ? t('defaultName') : current.name) : t('defaultName');
  const handoffs = current ? current.steps.filter(handsOff).length : 0;
  const url = `/team/v1/projects/${encodeURIComponent(project.id)}/workflow`;

  const choose = async (w: Workflow) => {
    const workflowId = w.is_default ? null : w.id;
    if (workflowId === (project.workflow_id ?? null)) return;
    setBusy(true);
    try {
      const { plan } = await teamApi.post<{ plan: MappingPlan }>(url, { workflow_id: workflowId, dry_run: true });
      setPending({ workflowId, name: w.is_default ? t('defaultName') : w.name, plan,
        targetKeys: w.is_default ? data.statuses.map((s) => s.key) : w.steps.map((s) => s.status_key) });
    } catch (err) {
      toast.error(errorText(t, err));
    } finally {
      setBusy(false);
    }
  };

  const apply = async (mapping: Record<string, string>) => {
    if (!pending) return;
    setBusy(true);
    try {
      const out = await teamApi.post<{ updated_issues: number }>(url, {
        workflow_id: pending.workflowId,
        ...(pending.plan.required.length ? { status_mapping: mapping } : {}),
      });
      toast.success(t('mapping.switched', { project: project.title, workflow: pending.name, count: out.updated_issues }));
      setPending(null);
      data.reload();
    } catch (err) {
      toast.error(errorText(t, err));
    } finally {
      setBusy(false);
    }
  };

  const label = (
    <>
      <WorkflowIcon aria-hidden size={14} className="shrink-0 text-muted-foreground" />
      <span className="truncate font-medium">{name}</span>
      {handoffs > 0 && <span className="shrink-0 text-muted-foreground">· {t('settings.handoffs', { count: handoffs })}</span>}
    </>
  );

  return (
    <div className="flex min-h-8 items-center gap-2 text-13">
      <span className="w-20 shrink-0 text-muted-foreground">{t('project.label')}</span>
      {!canManage ? (
        <span className="inline-flex min-w-0 items-center gap-1.5">{label}</span>
      ) : (
        <DropdownMenu>
          <DropdownMenuTrigger asChild disabled={busy}>
            <button type="button" aria-label={t('project.pickerTitle')}
              className="-ml-1 inline-flex min-w-0 items-center gap-1.5 rounded-md px-1 py-0.5 transition-colors hover:bg-[var(--surface-hover)]">
              {label}
              <ChevronDown aria-hidden size={12} className="shrink-0 text-muted-foreground" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-80">
            <DropdownMenuLabel>{t('project.pickerTitle')}</DropdownMenuLabel>
            {data.workflows.map((w) => {
              const usedBy = data.projects.filter((p) => w.project_ids.includes(p.id)).map((p) => p.title).join(t('listSeparator'));
              return (
                <DropdownMenuItem key={w.id} onSelect={() => void choose(w)}>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-2">
                      <span className="truncate font-medium">{w.is_default ? t('defaultName') : w.name}</span>
                      {w.is_default && (
                        <span className="rounded bg-[var(--surface-chip)] px-1.5 text-11 text-muted-foreground">
                          {t('project.defaultBadge')}
                        </span>
                      )}
                    </span>
                    <span className="block text-12 text-muted-foreground">{t('settings.statuses', { count: w.steps.length })}</span>
                    <span className="block truncate text-12 text-muted-foreground">
                      {usedBy ? t('project.usedByShort', { names: usedBy }) : t('project.usedByNobody')}
                    </span>
                  </span>
                  {w.id === current?.id && <Check aria-hidden size={14} className="shrink-0" />}
                </DropdownMenuItem>
              );
            })}
            {isAdmin && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => navigate(`${teamPath(spaceId, 'settings')}?tab=workflows`)}>
                  <Settings size={14} className="mr-2" />
                  {t('project.manage')}
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      <WorkflowMappingDialog
        plan={pending?.plan ?? null}
        variant={{ kind: 'switch', projectName: project.title, workflowName: pending?.name ?? '' }}
        targetKeys={pending?.targetKeys ?? []}
        statusOf={data.statusOf}
        pending={busy}
        onCancel={() => setPending(null)}
        onConfirm={(mapping) => void apply(mapping)}
      />
    </div>
  );
}
