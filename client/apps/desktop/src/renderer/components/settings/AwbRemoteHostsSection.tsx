/**
 * AwbRemoteHostsSection — 「远程主机」面板（AWB 产品模式）。
 *
 * 数据源是 Beatrice Server 上的当前 operator HOME（$HOME/.ssh/hosts.json +
 * keys/），经 AWB RPC 读写，不读本机桌面 ~/.ssh。Claude（cc-mgr）在节点上以
 * 该 operator 身份跑 beatrice_ssh MCP，也读同一份目录 —— 所以设置页加的主机
 * 正是 Claude 能连的那批，天然按 operator 隔离。
 */

import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus, Server, Trash2, Loader2, ChevronDown, ChevronRight } from 'lucide-react';

import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { refreshKnownAwbProjects } from '@/hooks/useKnownAwbProjects';

type AuthMethod = 'key' | 'password';
type HostStatus = 'disconnected' | 'connecting' | 'ready' | 'failed';

function statusVariables(status: HostStatus): { dot: string; label: string } {
  switch (status) {
    case 'ready':
      return { dot: 'var(--remote-status-ready)', label: 'remote.status.ready' };
    case 'connecting':
      return { dot: 'var(--remote-status-progress)', label: 'remote.status.connecting' };
    case 'failed':
      return { dot: 'var(--remote-status-failed)', label: 'remote.status.failed' };
    default:
      return { dot: 'var(--remote-status-disconnected)', label: 'remote.status.disconnected' };
  }
}

interface AwbSshProject {
  dir: string;
  name: string;
}

interface AwbHost {
  id: string;
  host: string;
  port: number;
  user: string;
  auth: AuthMethod;
  /** Directories on this host opened as sidebar projects. */
  projects: AwbSshProject[];
}

interface Raw {
  hosts?: Array<Record<string, unknown>>;
}

function asHosts(raw: unknown): AwbHost[] {
  const r = raw as Raw | undefined;
  const list = Array.isArray(r?.hosts) ? r.hosts : [];
  const out: AwbHost[] = [];
  for (const item of list) {
    const id = String(item?.id ?? '').trim();
    if (!id) continue;
    out.push({
      id,
      host: String(item?.host ?? '').trim(),
      port: Number(item?.port ?? 22),
      user: String(item?.user ?? '').trim(),
      auth: item?.auth === 'password' ? 'password' : 'key',
      projects: Array.isArray(item?.projects)
        ? (item.projects as Array<Record<string, unknown>>)
            .map((p) => ({ dir: String(p?.dir ?? '').trim(), name: String(p?.name ?? '').trim() }))
            .filter((p) => p.dir)
        : [],
    });
  }
  return out;
}

async function rpc(method: string, params?: Record<string, unknown>): Promise<unknown> {
  const res = await window.electronAPI.awb.rpc(method, params);
  return (res as { result?: unknown }).result;
}

/**
 * Directories on one host, opened as sidebar projects.
 *
 * The path is verified with ssh_fs_stat before saving: a typo here produces a
 * sidebar project whose file tree is permanently empty, which reads like a bug
 * rather than a typo.
 */
function HostProjects({
  host,
  onChanged,
}: {
  host: AwbHost;
  onChanged: () => Promise<void> | void;
}) {
  const { t } = useTranslation();
  const [dir, setDir] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);

  const add = useCallback(async () => {
    const target = dir.trim();
    if (!target) return;
    setBusy(true);
    try {
      const stat = (await rpc('ssh_fs_stat', { host: host.id, path: target })) as {
        type?: string;
      } | null;
      if (stat?.type !== 'dir') {
        toast.error(t('settings.remoteControl.awbHosts.projects.notADirectory', { path: target }));
        return;
      }
      await rpc('ssh_project_add', { host: host.id, dir: target, name: name.trim() });
      setDir('');
      setName('');
      await onChanged();
    } catch (e) {
      toast.error(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy(false);
    }
  }, [dir, name, host.id, onChanged, t]);

  const remove = useCallback(
    async (target: string) => {
      setBusy(true);
      try {
        await rpc('ssh_project_remove', { host: host.id, dir: target });
        await onChanged();
      } catch (e) {
        toast.error(String(e instanceof Error ? e.message : e));
      } finally {
        setBusy(false);
      }
    },
    [host.id, onChanged],
  );

  return (
    <div className="flex flex-col gap-2 pb-4 pl-16 pr-5">
      <span className="text-12" style={{ color: 'var(--settings-integration-subtitle)' }}>
        {t('settings.remoteControl.awbHosts.projects.label')}
      </span>
      {host.projects.length > 0 ? (
        <ul className="flex flex-col gap-1">
          {host.projects.map((project) => (
            <li key={project.dir} className="flex items-center gap-2">
              <span
                className="min-w-0 flex-1 truncate text-13"
                style={{ color: 'var(--settings-section-title)' }}
                title={project.dir}
              >
                {project.name === project.dir ? project.dir : `${project.name} · ${project.dir}`}
              </span>
              <button
                type="button"
                onClick={() => void remove(project.dir)}
                disabled={busy}
                aria-label={t('settings.remote.button.remove')}
                className={cn(
                  'flex h-7 w-7 items-center justify-center rounded-full transition-colors',
                  busy && 'cursor-not-allowed opacity-60',
                )}
                style={{ color: 'var(--settings-integration-subtitle)' }}
              >
                <Trash2 size={14} />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="flex items-center gap-2">
        <input
          value={dir}
          onChange={(ev) => setDir(ev.target.value)}
          placeholder="/srv/app"
          spellCheck={false}
          className="min-w-0 flex-1 rounded-lg px-3 py-1.5 text-13 outline-none"
          style={{
            backgroundColor: 'var(--settings-input-bg)',
            border: '1px solid var(--settings-input-border)',
            color: 'var(--settings-input-text)',
          }}
        />
        <input
          value={name}
          onChange={(ev) => setName(ev.target.value)}
          placeholder={t('settings.remoteControl.awbHosts.projects.namePlaceholder')}
          className="w-36 shrink-0 rounded-lg px-3 py-1.5 text-13 outline-none"
          style={{
            backgroundColor: 'var(--settings-input-bg)',
            border: '1px solid var(--settings-input-border)',
            color: 'var(--settings-input-text)',
          }}
        />
        <button
          type="button"
          onClick={() => void add()}
          disabled={busy || !dir.trim()}
          className={cn(
            'flex h-8 shrink-0 items-center gap-1 rounded-full px-3 text-13 leading-none font-medium border',
            (busy || !dir.trim()) && 'cursor-not-allowed opacity-60',
          )}
          style={{
            backgroundColor: 'var(--settings-btn-secondary-bg)',
            borderColor: 'var(--settings-btn-secondary-border)',
            color: 'var(--settings-btn-secondary-text)',
          }}
        >
          {busy ? <Loader2 size={13} className="animate-spin" /> : <Plus size={13} />}
          <span className="relative top-px">
            {t('settings.remoteControl.awbHosts.projects.add')}
          </span>
        </button>
      </div>
    </div>
  );
}

function LabeledInput({
  label,
  placeholder,
  value,
  onChange,
  disabled,
  type = 'text',
}: {
  label: string;
  placeholder?: string;
  disabled?: boolean;
  value: string;
  onChange: (v: string) => void;
  type?: 'text' | 'password';
}) {
  return (
    <label className="flex flex-col gap-1">
      <span
        className="text-12 font-medium"
        style={{ color: 'var(--settings-section-sublabel)' }}
      >
        {label}
      </span>
      <input
        type={type}
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        className={cn(
          'h-9 rounded-lg border bg-transparent px-3 text-13 outline-none',
          disabled && 'cursor-not-allowed opacity-60',
        )}
        style={{
          borderColor: 'var(--settings-theme-card-border)',
          color: 'var(--settings-section-title)',
        }}
      />
    </label>
  );
}

function RadioOption({
  checked,
  label,
  onClick,
}: {
  checked: boolean;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex flex-1 flex-col gap-1 items-start text-left rounded-lg border p-3 transition-colors"
      style={{
        backgroundColor: checked
          ? 'color-mix(in srgb, var(--settings-section-title) 12%, transparent)'
          : 'transparent',
        borderColor: checked
          ? 'var(--settings-section-title)'
          : 'var(--settings-theme-card-border)',
        color: 'var(--settings-section-title)',
      }}
    >
      <span className="text-13 font-medium">{label}</span>
    </button>
  );
}

export function AwbRemoteHostsSection() {
  const { t } = useTranslation();
  const [hosts, setHosts] = useState<AwbHost[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [busyRemove, setBusyRemove] = useState<string | null>(null);
  const [busyTest, setBusyTest] = useState<string | null>(null);
  const [statusById, setStatusById] = useState<Record<string, HostStatus>>({});
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [id, setId] = useState('');
  const [remoteHost, setRemoteHost] = useState('');
  const [port, setPort] = useState('22');
  const [user, setUser] = useState('');
  const [auth, setAuth] = useState<AuthMethod>('key');
  const [secret, setSecret] = useState('');

  const refresh = useCallback(async () => {
    try {
      setLoading(true);
      setHosts(asHosts(await rpc('ssh_host_list')));
    } catch (e) {
      toast.error(String(e instanceof Error ? e.message : e));
    } finally {
      setLoading(false);
    }
  }, []);

  // Adding a directory must show up in the sidebar right away, so refresh both
  // this list and the sidebar's project source.
  const refreshAfterProjectChange = useCallback(async () => {
    await refresh();
    await refreshKnownAwbProjects();
  }, [refresh]);


  useEffect(() => {
    void refresh();
  }, [refresh]);

  const isEditing = Boolean(editingId);
  const valid = useMemo(() => {
    if (!id.trim() || /\s|[*?!]/.test(id)) return false;
    if (!remoteHost.trim()) return false;
    if (!user.trim()) return false;
    if (!isEditing && !secret.trim()) return false;
    return true;
  }, [id, remoteHost, user, secret, isEditing]);

  const resetForm = () => {
    setId('');
    setRemoteHost('');
    setPort('22');
    setUser('');
    setAuth('key');
    setSecret('');
    setEditingId(null);
  };

  const startEdit = async (host: AwbHost) => {
    setShowForm(true);
    setEditingId(host.id);
    setId(host.id);
    setRemoteHost(host.host);
    setPort(String(host.port || 22));
    setUser(host.user);
    setAuth(host.auth);
    setSecret('');
    try {
      const raw = await rpc('ssh_host_secret', { id: host.id });
      const nested = raw && typeof raw === 'object' ? (raw as { result?: unknown }).result : undefined;
      const detail = (nested && typeof nested === 'object' ? nested : raw) as {
        auth?: string;
        secret?: string;
      };
      if (detail?.auth === 'password' || detail?.auth === 'key') setAuth(detail.auth);
      const secretValue = typeof detail?.secret === 'string' ? detail.secret : '';
      setSecret(secretValue);
    } catch (e) {
      toast.error(String(e instanceof Error ? e.message : e));
    }
  };

  const onSubmit = async (ev: FormEvent) => {
    ev.preventDefault();
    if (!valid) return;
    try {
      setSaving(true);
      if (isEditing && editingId) {
        await rpc('ssh_host_update', {
          id: editingId,
          new_id: id.trim(),
          host: remoteHost.trim(),
          port: Number(port) || 22,
          user: user.trim(),
          auth,
          ...(secret.trim() ? { secret } : {}),
        });
        toast.success(t('settings.remoteControl.awbHosts.saved'));
      } else {
        await rpc('ssh_host_add', {
          id: id.trim(),
          host: remoteHost.trim(),
          port: Number(port) || 22,
          user: user.trim(),
          auth,
          secret,
        });
        toast.success(t('settings.remoteControl.awbHosts.saved'));
      }
      resetForm();
      setShowForm(false);
      await refresh();
    } catch (e) {
      toast.error(String(e instanceof Error ? e.message : e));
    } finally {
      setSaving(false);
    }
  };

  const testSaved = async (hostId: string) => {
    try {
      setBusyTest(hostId);
      setStatusById((prev) => ({ ...prev, [hostId]: 'connecting' }));
      await rpc('ssh_host_test', { id: hostId });
      setStatusById((prev) => ({ ...prev, [hostId]: 'ready' }));
      toast.success(t('settings.remoteControl.awbHosts.testOk'));
    } catch (e) {
      setStatusById((prev) => ({ ...prev, [hostId]: 'failed' }));
      toast.error(String(e instanceof Error ? e.message : e));
    } finally {
      setBusyTest(null);
    }
  };

  const remove = async (hostId: string) => {
    try {
      setBusyRemove(hostId);
      await rpc('ssh_host_remove', { id: hostId });
      await refresh();
    } catch (e) {
      toast.error(String(e instanceof Error ? e.message : e));
    } finally {
      setBusyRemove(null);
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex justify-end">
        <button
          type="button"
          onClick={() => {
            if (showForm && !isEditing) {
              setShowForm(false);
              resetForm();
              return;
            }
            resetForm();
            setShowForm(true);
          }}
          className="flex h-8 items-center gap-1.5 rounded-full px-[14px] text-13 leading-none font-medium border"
          style={{
            backgroundColor: 'var(--settings-btn-secondary-bg)',
            borderColor: 'var(--settings-btn-secondary-border)',
            color: 'var(--settings-btn-secondary-text)',
          }}
        >
          <Plus size={14} />
          <span className="relative top-px">{t('settings.remote.button.add')}</span>
        </button>
      </div>

      <div
        className="flex flex-col rounded-xl bg-[var(--settings-theme-card-bg)]"
        style={{ border: '1px solid var(--settings-theme-card-border)' }}
      >
      {loading ? (
        <div className="flex items-center gap-2 px-5 py-6 text-13" style={{ color: 'var(--settings-integration-subtitle)' }}>
          <Loader2 size={14} className="animate-spin" />
          {t('settings.remoteControl.awbHosts.loading')}
        </div>
      ) : hosts.length === 0 && !showForm ? (
        <div className="px-5 py-6 text-center">
          <p className="text-13" style={{ color: 'var(--settings-integration-subtitle)' }}>
            {t('settings.remote.empty.title')}
          </p>
        </div>
      ) : (
        <ul className="flex flex-col">
          {hosts.map((h, index) => (
            <li
              key={h.id}
              style={index === 0 ? undefined : { borderTop: '1px solid var(--settings-theme-card-border)' }}
            >
              <div className="flex items-center gap-3 px-5 py-4">
              <button
                type="button"
                onClick={() => (editingId === h.id ? (setShowForm(false), resetForm()) : void startEdit(h))}
                aria-label={t(editingId === h.id ? 'settings.remote.button.collapse' : 'settings.remote.button.expand')}
                className="flex h-5 w-5 items-center justify-center transition-colors"
                style={{ color: 'var(--settings-integration-subtitle)' }}
              >
                {editingId === h.id ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              </button>
              <div
                className="flex h-9 w-9 items-center justify-center rounded-lg"
                style={{
                  backgroundColor: 'var(--settings-integration-avatar-bg)',
                  border: '1px solid var(--settings-integration-avatar-border)',
                  color: 'var(--settings-integration-avatar-icon)',
                }}
              >
                <Server size={18} />
              </div>
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                {(() => {
                  const status = busyTest === h.id ? 'connecting' : (statusById[h.id] ?? 'disconnected');
                  const { dot, label } = statusVariables(status);
                  const authLabel = h.auth === 'password'
                    ? t('settings.remoteControl.awbHosts.auth.password')
                    : t('settings.remoteControl.awbHosts.auth.key');
                  return (
                    <>
                      <div className="flex items-center gap-2">
                        <span
                          className="truncate text-14 font-medium leading-tight"
                          style={{ color: 'var(--settings-section-title)' }}
                        >
                          {h.id}
                        </span>
                        <span
                          className="h-1.5 w-1.5 shrink-0 rounded-full"
                          style={{ backgroundColor: dot }}
                          aria-hidden
                        />
                        <span className="text-12" style={{ color: 'var(--settings-integration-subtitle)' }}>
                          {t(`settings.${label}`)}
                        </span>
                      </div>
                      <span
                        className="truncate text-13 leading-tight"
                        style={{ color: 'var(--settings-integration-subtitle)' }}
                      >
                        {`${h.user}@${h.host}:${h.port} · ${t('settings.remote.viaAuth', { label: authLabel })}`}
                      </span>
                    </>
                  );
                })()}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void testSaved(h.id)}
                  disabled={busyTest === h.id || busyRemove === h.id}
                  className={cn(
                    'flex h-8 items-center justify-center rounded-full px-[14px] text-13 leading-none font-medium border',
                    (busyTest === h.id || busyRemove === h.id) && 'cursor-not-allowed opacity-60',
                  )}
                  style={{
                    backgroundColor: 'var(--settings-btn-secondary-bg)',
                    borderColor: 'var(--settings-btn-secondary-border)',
                    color: 'var(--settings-btn-secondary-text)',
                  }}
                >
                  <span className="relative top-px">
                    {busyTest === h.id
                      ? t('settings.remoteControl.awbHosts.testing')
                      : t('settings.remoteControl.awbHosts.test')}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => void remove(h.id)}
                  disabled={busyRemove === h.id || busyTest === h.id}
                  aria-label={t('settings.remote.button.remove')}
                  className={cn(
                    'flex h-8 w-8 items-center justify-center rounded-full transition-colors',
                    (busyRemove === h.id || busyTest === h.id) && 'cursor-not-allowed opacity-60',
                  )}
                  style={{ color: 'var(--settings-integration-subtitle)' }}
                >
                  {busyRemove === h.id ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={16} />}
                </button>
              </div>
              </div>
              <HostProjects host={h} onChanged={refreshAfterProjectChange} />
            </li>
          ))}
        </ul>
      )}

      {showForm ? (
        <form
          onSubmit={(ev) => void onSubmit(ev)}
          className="flex flex-col gap-3 px-5 py-4"
          style={{ borderTop: '1px solid var(--settings-theme-card-border)' }}
        >
          <p
            className="text-13 font-medium"
            style={{ color: 'var(--settings-section-sublabel)' }}
          >
            {isEditing
              ? t('settings.remote.edit.title', { id })
              : t('settings.remote.add.title')}
          </p>
          <div className="grid grid-cols-2 gap-3">
            <LabeledInput
              label={t('settings.remote.add.alias')}
              placeholder="web-1"
              value={id}
              onChange={setId}
            />
            <LabeledInput
              label={t('settings.remote.add.hostname')}
              placeholder="example.com or 1.2.3.4"
              value={remoteHost}
              onChange={setRemoteHost}
            />
            <LabeledInput
              label={t('settings.remote.add.user')}
              placeholder="ubuntu"
              value={user}
              onChange={setUser}
            />
            <LabeledInput
              label={t('settings.remote.add.port')}
              placeholder="22"
              value={port}
              onChange={(v) => setPort(v.replace(/[^0-9]/g, ''))}
            />
          </div>
          <div className="flex flex-col gap-2">
            <label
              className="text-12 font-medium"
              style={{ color: 'var(--settings-section-sublabel)' }}
            >
              {t('settings.remote.add.authMethod')}
            </label>
            <div className="flex gap-4">
              <RadioOption
                checked={auth === 'key'}
                label={t('settings.remoteControl.awbHosts.auth.key')}
                onClick={() => {
                  setAuth('key');
                  setSecret('');
                }}
              />
              <RadioOption
                checked={auth === 'password'}
                label={t('settings.remoteControl.awbHosts.auth.password')}
                onClick={() => {
                  setAuth('password');
                  setSecret('');
                }}
              />
            </div>
            {auth === 'key' ? (
              <label className="flex flex-col gap-1">
                <span
                  className="text-12 font-medium"
                  style={{ color: 'var(--settings-section-sublabel)' }}
                >
                  {t('settings.remoteControl.awbHosts.privateKey')}
                </span>
                <textarea
                  className="min-h-20 resize-y rounded-lg border bg-transparent px-3 py-2 font-mono text-12 outline-none"
                  style={{
                    borderColor: 'var(--settings-theme-card-border)',
                    color: 'var(--settings-section-title)',
                  }}
                  value={secret}
                  onChange={(e) => setSecret(e.target.value)}
                  placeholder={isEditing
                    ? t('settings.remoteControl.awbHosts.secretSaved')
                    : '-----BEGIN OPENSSH PRIVATE KEY-----'}
                />
              </label>
            ) : (
              <LabeledInput
                label={t('settings.remoteControl.awbHosts.password')}
                type="password"
                value={secret}
                onChange={setSecret}
                placeholder={isEditing ? t('settings.remoteControl.awbHosts.secretSaved') : undefined}
              />
            )}
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              disabled={saving}
              onClick={() => {
                setShowForm(false);
                resetForm();
              }}
              className="flex h-8 items-center rounded-full px-[14px] text-13 leading-none font-medium border"
              style={{
                backgroundColor: 'transparent',
                borderColor: 'var(--settings-btn-secondary-border)',
                color: 'var(--settings-btn-secondary-text)',
              }}
            >
              <span className="relative top-px">{t('settings.remote.add.cancel')}</span>
            </button>
            <button
              type="submit"
              disabled={!valid || saving}
              className={cn(
                'flex h-8 items-center rounded-full px-[14px] text-13 leading-none font-medium border',
                (!valid || saving) && 'cursor-not-allowed opacity-60',
              )}
              style={{
                backgroundColor: 'var(--settings-btn-secondary-bg)',
                borderColor: 'var(--settings-btn-secondary-border)',
                color: 'var(--settings-btn-secondary-text)',
              }}
            >
              <span className="relative top-px">
                {saving
                  ? t('settings.remoteControl.awbHosts.testing')
                  : isEditing
                    ? t('settings.remote.edit.submit')
                    : t('settings.remote.add.submit')}
              </span>
            </button>
          </div>
        </form>
      ) : null}
      </div>
    </div>
  );
}
