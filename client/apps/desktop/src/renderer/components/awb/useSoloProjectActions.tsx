import { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { AwbCreateProjectDialog } from './AwbCreateProjectDialog';
import { AwbSshBrowseDialog } from '@/components/settings/AwbSshBrowseDialog';
import { parseAwbSshBrowseHosts, type AwbSshBrowseHost } from '@/components/settings/awbSshBrowse';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { refreshKnownAwbProjects } from '@/hooks/useKnownAwbProjects';
import { importLocalProjectToAwb } from '@/lib/awbImportLocalProject';
import { toast } from '@/lib/toast';
import { buildSshProjectWorkingDir } from '../../../shared/awbProfile';

type ProjectRequest = {
  isCurrent: () => boolean;
  select: (workingDir: string) => void;
};

type ProjectDialog = ProjectRequest & (
  | { type: 'create' }
  | { type: 'remote'; hosts: AwbSshBrowseHost[] }
);

export function useSoloProjectActions({
  onProjectReady,
  scope = true,
  canPrepare,
  nested = false,
}: {
  onProjectReady: (workingDir: string) => void;
  scope?: string | boolean;
  canPrepare?: () => boolean;
  nested?: boolean;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const generation = useRef(0);
  const pending = useRef<ProjectRequest | null>(null);
  const [dialog, setDialog] = useState<ProjectDialog | null>(null);
  useLayoutEffect(() => () => { generation.current += 1; }, [scope]);

  function prepare(): ProjectRequest | null {
    if (!scope || pending.current?.isCurrent() || dialog?.isCurrent() || canPrepare?.() === false) return null;
    const owner = getDataOwnerGeneration();
    const version = generation.current;
    const isCurrent = () => generation.current === version && isDataOwnerGenerationCurrent(owner);
    return {
      isCurrent,
      select: (workingDir) => { if (isCurrent()) onProjectReady(workingDir); },
    };
  }

  function onCreateEmptyProject() {
    const request = prepare();
    if (request) setDialog({ ...request, type: 'create' });
  }

  async function onImportLocalFolder() {
    const request = prepare();
    if (!request) return;
    pending.current = request;
    try {
      const outcome = await importLocalProjectToAwb(t, undefined, { announceSuccess: false });
      if (!request.isCurrent()) return;
      if (outcome.ok) request.select(outcome.imported.workingDir);
      else if (outcome.reason !== 'canceled') toast.error(outcome.message ?? t('ccAgent.sidebar.createProjectFailed'));
    } catch {
      if (request.isCurrent()) toast.error(t('ccAgent.sidebar.createProjectFailed'));
    } finally {
      if (pending.current === request) pending.current = null;
    }
  }

  async function onAddRemoteProject() {
    const request = prepare();
    if (!request) return;
    pending.current = request;
    try {
      const response = await window.electronAPI.awb.rpc('ssh_host_list', {});
      if (!request.isCurrent()) return;
      const hosts = parseAwbSshBrowseHosts((response as { result?: unknown } | null)?.result ?? response);
      if (hosts.length === 0) {
        toast.warning(t('ccAgent.draft.noSshHostsYet'));
        navigate('/settings?tab=remote-control');
        return;
      }
      setDialog({ ...request, type: 'remote', hosts });
    } catch {
      if (request.isCurrent()) toast.error(t('ccAgent.draft.sshHostListFailed'));
    } finally {
      if (pending.current === request) pending.current = null;
    }
  }

  const closeDialog = (open: boolean) => { if (!open) setDialog(null); };
  return {
    onCreateEmptyProject,
    onImportLocalFolder,
    onAddRemoteProject,
    dialog: scope && dialog?.isCurrent() && (dialog.type === 'create' ? (
      <AwbCreateProjectDialog open onOpenChange={closeDialog} onCreated={dialog.select} />
    ) : (
      <AwbSshBrowseDialog
        open
        host={null}
        hosts={dialog.hosts}
        nested={nested}
        onOpenChange={closeDialog}
        onAdded={refreshKnownAwbProjects}
        onProjectAdded={(host, dir) => dialog.select(buildSshProjectWorkingDir(host, dir))}
      />
    )),
  };
}
