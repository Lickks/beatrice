/**
 * 导入的本机 CLI 会话(Codex)在 AWB 产品模式下的只读提示条 + 交接入口。
 *
 * 为什么是交接而不是「切引擎继续」:原版的 session-agent-switch 是同一条会话原地
 * 换引擎,前提是活儿还在同一台机器同一个目录里。导入进来的 Codex 会话 cwd 在用户
 * 本机,而 AWB 的 Claude 跑在 Server 上——工作区必须换,原地切换的停泊 / resume
 * 语义在跨机器场景下不成立。所以这里让用户选一个 Server 工作区,建一条新的 AWB
 * 会话,把交接文本(复用 buildHandoffText)写成它的 agent_switch 边界行。
 */

import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { ArrowRight } from 'lucide-react';

import { FolderPickerPopover } from '@/components/new-chat/FolderPickerPopover';
import { Spinner } from '@/components/ui/spinner';
import { useProjectPickerOptions } from '@/hooks/useProjectPickerOptions';
import { useCCSessions } from '@/hooks/useCCSessions';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { getDraft, getFastModeForModel } from '@/state/newMakerDraft';
import { AWB_REMOTE_HOST_ID } from '../../../shared/awbProfile';

export function ImportedSessionHandoffBar({ sourceSessionId }: { sourceSessionId: string }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { createSession } = useCCSessions();
  const projectOptions = useProjectPickerOptions();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const handoffTo = useCallback(async (workingDir: string) => {
    if (busy) return;
    setBusy(true);
    try {
      // 目标会话的模型 / 权限跟随用户最近一次 Claude 草稿偏好,与其它「代建会话」
      // 入口(skillhub 诊断)同口径,避免这里自造一套默认值。
      const prefs = getDraft().lastByVendor.cc;
      const newSession = await createSession({
        agentKind: 'cc',
        workingDir,
        workspaceKind: 'project',
        remoteHostId: AWB_REMOTE_HOST_ID,
        model: prefs.model,
        effort: prefs.effort,
        permissionMode: prefs.permissionMode,
        fastMode: getFastModeForModel(prefs.model),
      });
      if (!newSession) {
        toast.error(t('ccAgent.importedHandoff.failed'));
        return;
      }
      await window.electronAPI.localDb.sessionImport.handoff({
        sourceSessionId,
        targetSessionId: newSession.id,
      });
      setPickerOpen(false);
      navigate(`/cc-agent/${newSession.id}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('ccAgent.importedHandoff.failed'));
    } finally {
      setBusy(false);
    }
  }, [busy, createSession, navigate, sourceSessionId, t]);

  return (
    <div
      role="status"
      className="mb-2 flex items-center justify-between gap-3 rounded-xl border border-[var(--border-default)] bg-[var(--warning-bg-soft)] px-3 py-2 text-12 leading-5 text-[var(--text-secondary)]"
    >
      <span className="min-w-0">{t('ccAgent.importedHandoff.readOnly')}</span>
      <FolderPickerPopover
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        onSelect={(folderPath) => handoffTo(folderPath)}
        projectOptions={projectOptions}
        hideLocalWorkspaceActions
        side="top"
      >
        <button
          type="button"
          disabled={busy}
          className={cn(
            'inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3 text-12 font-medium active:scale-[0.98]',
            'border border-[var(--border-default)] bg-[var(--bg-elevated)] text-[var(--text-primary)]',
            'transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-60',
          )}
        >
          {busy ? <Spinner size={14} spinning /> : <ArrowRight size={14} />}
          {t('ccAgent.importedHandoff.continueHere')}
        </button>
      </FolderPickerPopover>
    </div>
  );
}
