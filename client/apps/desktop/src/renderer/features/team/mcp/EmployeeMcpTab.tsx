/**
 * 数字员工详情「能力 → MCP」（照 Multica agents/components/tabs/mcp-config-tab.tsx），三张卡片，只有标题不写说明：
 *
 * 1. 它自己的 MCP server：一行一条，重命名 / 编辑配置（弹窗，可视化或 JSON）/ 删除，「添加 MCP Server」；「编辑 JSON」
 *    打开整段 JSON（EmployeeTabs 的 McpJsonDialog）。存在 `mcp_config` 里，可能含令牌，只有能管它的人看得到（别人看到「已配置」）
 * 2. 团队空间 MCP Server：从空间库分配给它，按它启停（停用保留分配）、移除；配置在空间设置里，这里看不到
 * 3. 工位自带：它工位用户级配置里已有的 MCP（Claude `.claude.json`、Codex `config.toml`），只读；
 *    和上面两类同名的标「已覆盖」（派发时上面两类的同名条目替掉它）
 *
 * 改动都立即保存，从下一次运行生效，这句在页面底部只写一次。
 */
import { Braces, Pencil, Plus, RefreshCw, Settings2, Trash2, X } from 'lucide-react';
import { useMemo, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
import { Button } from '@/components/ui/button';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/lib/toast';

import { TeamTip } from '../components/TeamTip';
import { employeeError } from '../employees/EmployeeForm';
import { McpJsonDialog } from '../employees/EmployeeTabs';
import { employeeApi, type TeamEmployee } from '../employees/types';
import { CardHead } from '../skills/EmployeeSkillsTab';
import { mcpAssignedOptions, mcpLibraryOptions, mcpLocalOptions } from '../query/pageQueries';
import { useTeamQuery } from '../query/useTeamQuery';
import { McpServerDialog } from './McpServerDialog';
import {
  MCP_NAME_RE,
  listOwnMcpServers,
  mcpApi,
  removeOwnMcpServer,
  upsertOwnMcpServer,
  type LibraryMcpServer,
  type LocalMcpServer,
  type OwnMcpServer,
} from './mcp';

const LIST_CLASS = 'divide-y divide-[var(--settings-theme-card-border)] border-t border-[var(--settings-theme-card-border)]';
const NOTE_CLASS = 'px-4 pb-3.5 text-13 text-[var(--text-secondary)]';

export function Badge({ children }: { children: ReactNode }) {
  return (
    <span className="shrink-0 rounded-full border border-[var(--border-default)] px-2 py-0.5 text-11 text-[var(--text-secondary)]">
      {children}
    </span>
  );
}

/** 一行：名称 + 连接方式，右边放徽标和操作 */
export function McpRow({ name, transport, children }: { name: ReactNode; transport: string; children?: ReactNode }) {
  const { t } = useTranslation('teamEmployees');
  return (
    <li className="flex min-h-12 items-center gap-3 px-4 py-2.5">
      <div className="min-w-0 flex-1">
        <div className="truncate text-13 font-medium text-[var(--text-primary)]">{name}</div>
        <div className="truncate text-12 text-[var(--text-secondary)]">{t(`mcp.transport.${transport}`, { defaultValue: transport })}</div>
      </div>
      {children}
    </li>
  );
}

/** 行内改名：Enter 保存，Esc 取消；名称规则和弹窗一样 */
export function RenameInput({ initial, taken, label, onCancel, onSubmit }: {
  initial: string;
  taken: Set<string>;
  label: string;
  onCancel: () => void;
  onSubmit: (name: string) => Promise<void>;
}) {
  const { t } = useTranslation('teamEmployees');
  const [draft, setDraft] = useState(initial);
  const [busy, setBusy] = useState(false);
  const name = draft.trim();
  const error = !name ? t('mcp.dialog.nameRequired') : !MCP_NAME_RE.test(name) ? t('mcp.dialog.nameInvalid')
    : name !== initial && taken.has(name) ? t('mcp.dialog.nameDuplicate') : null;
  const submit = async () => {
    if (error || busy) return;
    if (name === initial) return onCancel();
    setBusy(true);
    try {
      await onSubmit(name);
    } finally {
      setBusy(false);
    }
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Enter') void submit();
    if (e.key === 'Escape') onCancel();
  };
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1">
      <div className="flex items-center gap-2">
        <Input autoFocus mono size="sm" className="min-w-0 flex-1" value={draft} onChange={setDraft} ariaLabel={label}
          error={Boolean(error)} onKeyDown={onKeyDown} disabled={busy} />
        <Button size="xs" variant="primary" compact disabled={Boolean(error)} loading={busy} onClick={() => void submit()}>
          {t('mcp.renameSave')}
        </Button>
        <Button size="xs" variant="secondary" compact disabled={busy} onClick={onCancel}>{t('common.cancel')}</Button>
      </div>
      {error && <p className="text-12 text-[var(--error-fg)]">{error}</p>}
    </div>
  );
}

/** 行尾三个图标按钮：重命名、编辑 / 替换配置、删除 */
export function RowActions({ name, configureLabel, onRename, onConfigure, onRemove }: {
  name: string;
  configureLabel: string;
  onRename: () => void;
  onConfigure: () => void;
  onRemove: () => void;
}) {
  const { t } = useTranslation('teamEmployees');
  const btn = (label: string, icon: ReactNode, onClick: () => void) => (
    <TeamTip text={label}>
      <Button size="xs" variant="secondary" tone="quiet" compact aria-label={`${label} ${name}`} onClick={onClick}>
        {icon}
      </Button>
    </TeamTip>
  );
  return (
    <div className="flex shrink-0 items-center gap-0.5">
      {btn(t('mcp.rename'), <Pencil size={13} />, onRename)}
      {btn(configureLabel, <Settings2 size={13} />, onConfigure)}
      {btn(t('mcp.remove'), <Trash2 size={13} />, onRemove)}
    </div>
  );
}

export function EmployeeMcpTab({ employee, onSaved }: { employee: TeamEmployee; onSaved: (e: TeamEmployee) => void }) {
  const { t } = useTranslation('teamEmployees');
  const editable = Boolean(employee.can_manage) && !employee.archived_at;
  const own = useMemo(() => listOwnMcpServers(employee.mcp_config), [employee.mcp_config]);
  const assigned = useTeamQuery<LibraryMcpServer[]>(mcpAssignedOptions(employee.space_id, employee.id), []);
  const assignedRows = Array.isArray(assigned.data) ? assigned.data : [];
  // 运行时实际拿到的名字：自己的 + 启用的空间条目，盖掉工位里同名的
  const effective = useMemo(() => new Set([...own.map((s) => s.name),
    ...assignedRows.filter((s) => s.enabled !== false).map((s) => s.name)]), [own, assignedRows]);
  return (
    <div className="flex flex-col gap-5">
      <OwnServers employee={employee} servers={own} editable={editable} onSaved={onSaved} />
      <SpaceServers employee={employee} rows={assignedRows} editable={editable} ownNames={new Set(own.map((s) => s.name))}
        loading={assigned.loading} error={assigned.loadError} setRows={assigned.setData} refresh={assigned.refresh} />
      <LocalServers spaceId={employee.space_id} employeeId={employee.id} effective={effective} />
      {editable && <p className="text-12 text-[var(--text-secondary)]">{t('mcp.nextRun')}</p>}
    </div>
  );
}

function OwnServers({ employee, servers, editable, onSaved }: {
  employee: TeamEmployee;
  servers: OwnMcpServer[];
  editable: boolean;
  onSaved: (e: TeamEmployee) => void;
}) {
  const { t } = useTranslation('teamEmployees');
  const dialog = useOptionalConfirmDialog();
  const [editing, setEditing] = useState<OwnMcpServer | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [jsonOpen, setJsonOpen] = useState(false);
  const names = useMemo(() => new Set(servers.map((s) => s.name)), [servers]);
  const redacted = employee.mcp_config === null;

  const save = async (doc: Record<string, unknown>, done: string) => {
    try {
      onSaved(await employeeApi.update(employee.id, { mcp_config: doc }));
      toast.success(done);
    } catch (e) {
      toast.error(employeeError(t, e).text);
      throw e;
    }
  };
  const remove = async (server: OwnMcpServer) => {
    const ok = !dialog || await dialog.confirm({
      title: t('mcp.own.deleteTitle', { name: server.name }),
      description: t('mcp.own.deleteDesc'),
      confirmText: t('mcp.remove'),
      confirmVariant: 'destructive',
    });
    if (ok) await save(removeOwnMcpServer(employee.mcp_config, server), t('mcp.own.deleted')).catch(() => undefined);
  };

  return (
    <section className={SETTINGS_CARD_CLASS} aria-label={t('mcp.own.title')}>
      <CardHead title={t('mcp.own.title')}>
        {!redacted && (
          <Button size="sm" variant="secondary" tone="quiet" compact onClick={() => setJsonOpen(true)}>
            <Braces size={13} />
            {t('settings.mcpEditJson')}
          </Button>
        )}
        {editable && !redacted && (
          <Button size="sm" variant="secondary" compact onClick={() => { setRenaming(null); setEditing(null); setDialogOpen(true); }}>
            <Plus size={14} />
            {t('mcp.add')}
          </Button>
        )}
      </CardHead>
      {redacted ? (
        <p className={NOTE_CLASS}>{employee.mcp_config_redacted ? t('settings.mcpRedacted') : t('mcp.own.empty')}</p>
      ) : servers.length === 0 ? (
        <p className={NOTE_CLASS}>{t('mcp.own.empty')}</p>
      ) : (
        <ul className={LIST_CLASS}>
          {servers.map((s) => (
            <McpRow key={s.name} transport={s.transport}
              name={renaming === s.name ? (
                <RenameInput initial={s.name} taken={names} label={t('mcp.rename')} onCancel={() => setRenaming(null)}
                  onSubmit={async (name) => {
                    // 失败时 save 已 toast，输入框留着让用户改完再提交
                    try {
                      await save(upsertOwnMcpServer(employee.mcp_config, s, name, s.config), t('mcp.own.renamed'));
                      setRenaming(null);
                    } catch {
                      /* 保留输入框 */
                    }
                  }} />
              ) : s.name}>
              {!s.enabled && <Badge>{t('mcp.disabled')}</Badge>}
              {editable && renaming !== s.name && (
                <RowActions name={s.name} configureLabel={t('mcp.editConfig')} onRename={() => setRenaming(s.name)}
                  onConfigure={() => { setRenaming(null); setEditing(s); setDialogOpen(true); }}
                  onRemove={() => void remove(s)} />
              )}
            </McpRow>
          ))}
        </ul>
      )}
      <McpJsonDialog employee={employee} open={jsonOpen} onOpenChange={setJsonOpen} onSaved={onSaved} />
      <McpServerDialog open={dialogOpen} server={editing} existingNames={names} hideNameWhenEditing onOpenChange={setDialogOpen}
        onSave={(name, config) => save(upsertOwnMcpServer(employee.mcp_config, editing, name, config),
          editing ? t('mcp.own.updated') : t('mcp.own.added'))} />
    </section>
  );
}

function SpaceServers({ employee, rows, editable, ownNames, loading, error, setRows, refresh }: {
  employee: TeamEmployee;
  rows: LibraryMcpServer[];
  editable: boolean;
  ownNames: Set<string>;
  loading: boolean;
  error: unknown;
  setRows: (rows: LibraryMcpServer[]) => void;
  refresh: () => void;
}) {
  const { t } = useTranslation('teamEmployees');
  const library = useTeamQuery<LibraryMcpServer[]>(mcpLibraryOptions(employee.space_id), []);
  const all = Array.isArray(library.data) ? library.data : [];
  // 已分配的照常列出；只有一条都没分配时才看空间库（没取到不能显示成「空间还没有 MCP Server」）
  const failure = error || (rows.length === 0 ? library.loadError : null);
  const ids = new Set(rows.map((r) => r.id));
  const available = all.filter((s) => !ids.has(s.id));
  const run = async (fn: () => Promise<LibraryMcpServer[]>, done?: string) => {
    try {
      setRows(await fn());
      if (done) toast.success(done);
    } catch (e) {
      toast.error(employeeError(t, e).text);
      refresh();
    }
  };
  return (
    <section className={SETTINGS_CARD_CLASS} aria-label={t('mcp.space.title')}>
      <CardHead title={t('mcp.space.title')}>
        {editable && available.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm" variant="secondary" compact>
                <Plus size={14} />
                {t('mcp.space.add')}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="max-h-72 max-w-80 overflow-auto">
              {available.map((s) => (
                <DropdownMenuItem key={s.id} className="gap-3"
                  onSelect={() => void run(() => mcpApi.assign(employee.id, s.id), t('mcp.space.added'))}>
                  <span className="min-w-0 flex-1 truncate">{s.name}</span>
                  <span className="shrink-0 text-12 text-[var(--text-secondary)]">
                    {t(`mcp.transport.${s.transport}`, { defaultValue: s.transport })}
                  </span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </CardHead>
      {failure ? (
        <p className="px-4 pb-3.5 text-13 text-[var(--error-fg)]" role="alert">{employeeError(t, failure).text}</p>
      ) : loading || (rows.length === 0 && library.loading) ? null : rows.length === 0 ? (
        <p className={NOTE_CLASS}>{all.length === 0 ? t('mcp.space.libraryEmpty') : t('mcp.space.noneAssigned')}</p>
      ) : (
        <ul className={LIST_CLASS}>
          {rows.map((s) => (
            <McpRow key={s.id} name={s.name} transport={s.transport}>
              {ownNames.has(s.name) && <Badge>{t('mcp.space.overridden')}</Badge>}
              {editable ? (
                <>
                  <Switch checked={s.enabled !== false} aria-label={t('mcp.space.toggle', { name: s.name })}
                    onCheckedChange={(enabled) => void run(() => mcpApi.setEnabled(employee.id, s.id, enabled))} />
                  <Button size="xxs" variant="secondary" tone="quiet" compact aria-label={t('mcp.space.remove', { name: s.name })}
                    onClick={() => void run(() => mcpApi.unassign(employee.id, s.id), t('mcp.space.removed'))}>
                    <X size={13} />
                  </Button>
                </>
              ) : s.enabled === false && <Badge>{t('mcp.disabled')}</Badge>}
            </McpRow>
          ))}
        </ul>
      )}
    </section>
  );
}

function LocalServers({ spaceId, employeeId, effective }: { spaceId: string; employeeId: string; effective: Set<string> }) {
  const { t } = useTranslation('teamEmployees');
  const { data, loadError: error, loading, refresh } = useTeamQuery<LocalMcpServer[]>(mcpLocalOptions(spaceId, employeeId), []);
  const rows = Array.isArray(data) ? data : [];
  return (
    <section className={SETTINGS_CARD_CLASS} aria-label={t('mcp.local.title')}>
      <CardHead title={t('mcp.local.title')}>
        <Button size="sm" variant="secondary" tone="quiet" compact disabled={loading} onClick={refresh}>
          <RefreshCw size={13} />
          {t('mcp.local.refresh')}
        </Button>
      </CardHead>
      {error ? (
        <p className="px-4 pb-3.5 text-13 text-[var(--error-fg)]" role="alert">{t('mcp.local.failed')}</p>
      ) : loading ? null : rows.length === 0 ? (
        <p className={NOTE_CLASS}>{t('mcp.local.empty')}</p>
      ) : (
        <ul className={LIST_CLASS}>
          {rows.map((s) => (
            <McpRow key={s.name} name={s.name} transport={s.transport}>
              {effective.has(s.name) ? <Badge>{t('mcp.local.overridden')}</Badge> : !s.enabled && <Badge>{t('mcp.local.disabled')}</Badge>}
            </McpRow>
          ))}
        </ul>
      )}
    </section>
  );
}
