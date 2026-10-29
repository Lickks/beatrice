/**
 * 「工位」页签（ADR-0028）：员工的所有者和空间 owner/admin 以员工身份浏览、修改它的工作目录，开终端；
 * SSH 项目看的是远程机器上的项目目录。
 *
 * 文件树和终端直接用 Solo 的组件，只是 remoteHostId 换成 `awb-employee:<id>`：main 据此连员工归属的
 * 节点、带那张工位票（票只留在 main，见 `main/awb/nodeScope.ts`）。
 */

import { Folder, FolderGit2, ListTodo, MessageSquare, RefreshCw, Server, SquareTerminal, Target, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState, type Dispatch, type SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';

import { SETTINGS_ROW_HINT_CLASS } from '@/components/settings/settingsRowClasses';
import { Button } from '@/components/ui/button';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { cn } from '@/lib/utils';

import {
  buildSshProjectWorkingDir,
  type EmployeeWorkspaceEntry,
  type EmployeeWorkspaceOpenResult,
} from '../../../../shared/awbProfile';
import type { FileBrowserState } from '../../right-sidebar/plugins/file-browser';
import { FileBrowserBody } from '../../right-sidebar/plugins/file-browser/FileBrowserBody';
import type { TabKindHostContext } from '../../right-sidebar/types';
import { disposeTerminalResources } from '../../workspace-terminal/disposeTerminal';
import { TerminalTabBody } from '../../workspace-terminal/TerminalTabBody';
import { DEFAULT_TERMINAL_STATE, type TerminalState } from '../../workspace-terminal/terminalState';
import { decodeTeamError } from '../api';
import { LoadFailed } from '../components/LoadStates';
import type { TeamEmployee } from './types';

type Side = 'remote' | 'scratch';

const KIND_ICON = { issue: ListTodo, chat: MessageSquare, goal: Target, project: FolderGit2, other: Folder } as const;

export function EmployeeWorkspaceTab({ employee, runId }: { employee: TeamEmployee; runId: string | null }) {
  const { t } = useTranslation('teamEmployees');
  const [opened, setOpened] = useState<EmployeeWorkspaceOpenResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [side, setSide] = useState<Side>('remote');
  const [browser, setBrowser] = useState<FileBrowserState>({ selectedFilePath: null });

  const load = useCallback(
    (focusRun: string | null) => {
      setError(null);
      window.electronAPI.team
        .openEmployeeWorkspace(employee.id, focusRun)
        .then((res) => {
          setOpened(res);
          const focus = res.focus;
          setSelected((current) => focus?.workspace ?? (res.workspaces.some((w) => w.name === current) ? current : null) ?? res.workspaces[0]?.name ?? null);
          setSide('remote');
          // SSH 项目默认看远程目录，运行落在 Server 侧临时目录里的子路径对它没意义
          const reveal = focus?.path && !res.workspaces.find((w) => w.name === focus.workspace)?.ssh ? focus.path : null;
          setBrowser(reveal ? { selectedFilePath: null, revealDirPath: reveal, revealDirNonce: Date.now() } : { selectedFilePath: null });
        })
        .catch((err: unknown) => setError(decodeTeamError(err).message));
    },
    [employee.id],
  );
  useEffect(() => load(runId), [load, runId]);

  const entry = opened?.workspaces.find((w) => w.name === selected) ?? null;
  const workdir = entry ? (entry.ssh && side === 'remote' ? buildSshProjectWorkingDir(entry.ssh.host, entry.ssh.dir) : `awb://${entry.name}`) : '';

  if (error) {
    return <LoadFailed title={t('workspace.loadFailed')} message={error} onRetry={() => load(runId)} />;
  }
  if (!opened) return <p className={SETTINGS_ROW_HINT_CLASS}>{t('workspace.loading')}</p>;

  return (
    <div className="flex w-full flex-col gap-3" data-testid="employee-workspace">
      <div className="flex items-start gap-3">
        <p className={cn(SETTINGS_ROW_HINT_CLASS, 'min-w-0 flex-1')}>{t('workspace.hint')}</p>
        <Button variant="secondary" size="sm" compact onClick={() => load(null)}>
          <RefreshCw size={13} />
          {t('workspace.refresh')}
        </Button>
      </div>
      {opened.workspaces.length === 0 ? (
        <p className="rounded-xl border border-dashed border-[var(--border-default)] px-4 py-8 text-center text-13 text-[var(--text-secondary)]">
          {t('workspace.empty')}
        </p>
      ) : (
        <div className="flex h-[calc(100vh-300px)] min-h-[480px] overflow-hidden rounded-xl border border-[var(--border-default)]">
          <ul className="w-60 shrink-0 overflow-y-auto border-r border-[var(--border-default)] py-1" role="listbox" aria-label={t('workspace.listLabel')}>
            {opened.workspaces.map((w) => (
              <WorkspaceRow
                key={w.name}
                entry={w}
                active={w.name === selected}
                onSelect={() => {
                  setSelected(w.name);
                  setSide('remote');
                  setBrowser({ selectedFilePath: null });
                }}
              />
            ))}
          </ul>
          {entry && (
            <WorkspaceBody
              key={`${opened.remoteHostId}|${workdir}`}
              entry={entry}
              workdir={workdir}
              remoteHostId={opened.remoteHostId}
              side={side}
              onSide={(next) => {
                setSide(next);
                setBrowser({ selectedFilePath: null });
              }}
              browser={browser}
              onBrowser={setBrowser}
            />
          )}
        </div>
      )}
    </div>
  );
}

function workspaceTitle(entry: EmployeeWorkspaceEntry, t: (key: string, opts?: Record<string, unknown>) => string): string {
  if (entry.kind === 'issue') return [entry.identifier, entry.title].filter(Boolean).join(' ');
  if (entry.kind === 'chat') return t('workspace.chatTitle', { title: entry.title || t('workspace.untitled') });
  if (entry.kind === 'goal') return t('workspace.goalTitle', { title: entry.title });
  if (entry.kind === 'project') return entry.title;
  return entry.name;
}

function WorkspaceRow({ entry, active, onSelect }: { entry: EmployeeWorkspaceEntry; active: boolean; onSelect: () => void }) {
  const { t } = useTranslation('teamEmployees');
  const Icon = entry.ssh ? Server : KIND_ICON[entry.kind];
  return (
    <li>
      <button
        type="button"
        role="option"
        aria-selected={active}
        data-workspace={entry.name}
        onClick={onSelect}
        className={cn(
          'flex w-full items-start gap-2 px-3 py-2 text-left text-13 hover:bg-[var(--surface-hover)]',
          active && 'bg-[var(--surface-chip)]',
        )}
      >
        <Icon size={14} className="mt-0.5 shrink-0 text-[var(--text-secondary)]" aria-hidden />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-[var(--text-primary)]" title={workspaceTitle(entry, t)}>
            {workspaceTitle(entry, t)}
          </span>
          <span className="truncate text-11 text-[var(--text-tertiary)]">
            {entry.ssh ? `${entry.ssh.host}:${entry.ssh.dir || '~'}` : entry.name}
          </span>
        </span>
        {entry.running && (
          <span className="shrink-0 rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5 text-11 text-[var(--warning-fg)]">
            {t('workspace.running')}
          </span>
        )}
      </button>
    </li>
  );
}

function WorkspaceBody({
  entry,
  workdir,
  remoteHostId,
  side,
  onSide,
  browser,
  onBrowser,
}: {
  entry: EmployeeWorkspaceEntry;
  workdir: string;
  remoteHostId: string;
  side: Side;
  onSide: (side: Side) => void;
  browser: FileBrowserState;
  onBrowser: Dispatch<SetStateAction<FileBrowserState>>;
}) {
  const { t } = useTranslation('teamEmployees');
  const [terminalOpen, setTerminalOpen] = useState(false);
  const ctx = useMemo<TabKindHostContext>(
    () => ({
      tabId: `employee-workspace:${remoteHostId}:${workdir}`,
      sessionId: '',
      workdir,
      remoteHostId,
      deviceLinkDeviceId: null,
      patchState: (patch) => onBrowser((prev) => ({ ...prev, ...(patch as Partial<FileBrowserState>) })),
      onVisibilityChange: () => undefined,
      setCloseInterceptor: () => () => undefined,
    }),
    [workdir, remoteHostId, onBrowser],
  );

  return (
    <div className="flex min-w-0 flex-1 flex-col">
      {(entry.running || entry.ssh) && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-[var(--border-default)] px-3 py-1.5 text-12">
          {entry.ssh && (
            <SegmentedControl<Side>
              value={side}
              onValueChange={onSide}
              aria-label={t('workspace.sideLabel')}
              height={26}
              optionHeight={22}
              options={[
                { value: 'remote', label: t('workspace.remote') },
                { value: 'scratch', label: t('workspace.scratch') },
              ]}
            />
          )}
          {entry.running && <span className="text-[var(--warning-fg)]">{t('workspace.runningWarning')}</span>}
        </div>
      )}
      <div className="flex min-h-0 flex-1 flex-col">
        <FileBrowserBody state={browser} ctx={ctx} active />
      </div>
      <div className="border-t border-[var(--border-default)]">
        <div className="flex items-center justify-between px-3 py-1">
          <span className="inline-flex items-center gap-1.5 text-12 text-[var(--text-secondary)]">
            <SquareTerminal size={13} aria-hidden />
            {t('workspace.terminal')}
          </span>
          <Button variant="ghost" size="sm" compact onClick={() => setTerminalOpen((v) => !v)} data-testid="employee-workspace-terminal-toggle">
            {terminalOpen ? <X size={13} /> : <SquareTerminal size={13} />}
            {terminalOpen ? t('workspace.closeTerminal') : t('workspace.openTerminal')}
          </Button>
        </div>
        {terminalOpen && <WorkspaceTerminal workdir={workdir} remoteHostId={remoteHostId} />}
      </div>
    </div>
  );
}

/** 一条终端，跟着这个页签走：关掉 / 切目录 / 离开页签就把远端 shell 一起关了。 */
function WorkspaceTerminal({ workdir, remoteHostId }: { workdir: string; remoteHostId: string }) {
  const [tabId] = useState(() => `employee-term-${crypto.randomUUID()}`);
  const [state, setState] = useState<TerminalState>(DEFAULT_TERMINAL_STATE);
  useEffect(() => () => disposeTerminalResources(tabId), [tabId]);
  const ctx = useMemo<TabKindHostContext>(
    () => ({
      tabId,
      sessionId: '',
      workdir,
      remoteHostId,
      deviceLinkDeviceId: null,
      patchState: (patch) => setState((prev) => ({ ...prev, ...(patch as Partial<TerminalState>) })),
      onVisibilityChange: () => undefined,
      setCloseInterceptor: () => () => undefined,
    }),
    [tabId, workdir, remoteHostId],
  );
  return (
    <div className="flex h-64 flex-col" data-testid="employee-workspace-terminal">
      <TerminalTabBody state={state} ctx={ctx} active />
    </div>
  );
}
