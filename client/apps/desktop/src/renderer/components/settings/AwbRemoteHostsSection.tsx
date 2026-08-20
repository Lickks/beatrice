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
import { Plus, Server, Trash2, Loader2 } from 'lucide-react';

import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';

type AuthMethod = 'key' | 'password';

interface AwbHost {
  id: string;
  host: string;
  port: number;
  user: string;
  auth: AuthMethod;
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
    });
  }
  return out;
}

async function rpc(method: string, params?: Record<string, unknown>): Promise<unknown> {
  const res = await window.electronAPI.awb.rpc(method, params);
  return (res as { result?: unknown }).result;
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
  hint,
  onClick,
}: {
  checked: boolean;
  label: string;
  hint: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex flex-1 flex-col gap-1 items-start text-left rounded-lg border p-3 transition-colors"
      style={{
        backgroundColor: checked
          ? 'var(--settings-menu-bg-selected)'
          : 'transparent',
        borderColor: checked
          ? 'var(--settings-menu-border-selected)'
          : 'var(--settings-theme-card-border)',
        color: 'var(--settings-section-title)',
      }}
    >
      <span className="text-13 font-medium">{label}</span>
      <span className="text-12" style={{ color: 'var(--settings-integration-subtitle)' }}>
        {hint}
      </span>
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
  const [showForm, setShowForm] = useState(false);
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

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const valid = useMemo(() => {
    if (!id.trim() || /\s|[*?!]/.test(id)) return false;
    if (!remoteHost.trim()) return false;
    if (!user.trim()) return false;
    if (!secret.trim()) return false;
    return true;
  }, [id, remoteHost, user, secret]);

  const resetForm = () => {
    setId('');
    setRemoteHost('');
    setPort('22');
    setUser('');
    setAuth('key');
    setSecret('');
  };

  const onSubmit = async (ev: FormEvent) => {
    ev.preventDefault();
    if (!valid) return;
    try {
      setSaving(true);
      await rpc('ssh_host_add', {
        id: id.trim(),
        host: remoteHost.trim(),
        port: Number(port) || 22,
        user: user.trim(),
        auth,
        secret,
      });
      toast.success(t('settings.remoteControl.awbHosts.saved'));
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
      await rpc('ssh_host_test', { id: hostId });
      toast.success(t('settings.remoteControl.awbHosts.testOk'));
    } catch (e) {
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
      {loading ? (
        <div className="flex items-center gap-2 text-13 text-[var(--text-tertiary)]">
          <Loader2 size={14} className="animate-spin" />
          {t('settings.remoteControl.awbHosts.loading')}
        </div>
      ) : hosts.length === 0 && !showForm ? (
        <p className="text-13 text-[var(--text-tertiary)]">
          {t('settings.remoteControl.awbHosts.empty')}
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {hosts.map((h) => (
            <li
              key={h.id}
              className="flex items-center gap-3 rounded border border-[var(--border-default)] bg-[var(--bg-elevated)] px-3 py-2"
            >
              <Server size={15} className="shrink-0 text-[var(--text-tertiary)]" />
              <div className="min-w-0 flex-1">
                <div className="truncate text-13 font-medium text-[var(--text-primary)]">
                  {h.id}
                </div>
                <div className="truncate text-12 text-[var(--text-tertiary)]">
                  {h.user ? `${h.user}@` : ''}
                  {h.host}:{h.port}
                  {' · '}
                  {h.auth === 'password'
                    ? t('settings.remoteControl.awbHosts.auth.password')
                    : t('settings.remoteControl.awbHosts.auth.key')}
                </div>
              </div>
              <button
                type="button"
                className="shrink-0 text-12 text-[var(--text-tertiary)] hover:text-[var(--text-primary)] disabled:opacity-50"
                onClick={() => void testSaved(h.id)}
                disabled={busyTest === h.id || busyRemove === h.id}
              >
                {busyTest === h.id
                  ? t('settings.remoteControl.awbHosts.testing')
                  : t('settings.remoteControl.awbHosts.test')}
              </button>
              <button
                type="button"
                className="shrink-0 text-[var(--text-tertiary)] transition-colors hover:text-[var(--danger)]"
                onClick={() => void remove(h.id)}
                disabled={busyRemove === h.id || busyTest === h.id}
                aria-label={`remove ${h.id}`}
              >
                {busyRemove === h.id ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : (
                  <Trash2 size={14} />
                )}
              </button>
            </li>
          ))}
        </ul>
      )}

      {showForm ? (
        <form
          onSubmit={(ev) => void onSubmit(ev)}
          className="flex flex-col gap-3 px-5 py-4 rounded-lg border"
          style={{ borderColor: 'var(--settings-theme-card-border)' }}
        >
          <p
            className="text-13 font-medium"
            style={{ color: 'var(--settings-section-sublabel)' }}
          >
            {t('settings.remote.add.title')}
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
                hint={t('settings.remoteControl.awbHosts.auth.keyHint')}
                onClick={() => {
                  setAuth('key');
                  setSecret('');
                }}
              />
              <RadioOption
                checked={auth === 'password'}
                label={t('settings.remoteControl.awbHosts.auth.password')}
                hint={t('settings.remoteControl.awbHosts.auth.passwordHint')}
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
                  placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                />
              </label>
            ) : (
              <LabeledInput
                label={t('settings.remoteControl.awbHosts.password')}
                type="password"
                value={secret}
                onChange={setSecret}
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
                  : t('settings.remote.add.submit')}
              </span>
            </button>
          </div>
        </form>
      ) : (
        <button
          type="button"
          className="flex w-fit items-center gap-1.5 text-13 text-[var(--accent)] hover:opacity-80"
          onClick={() => setShowForm(true)}
        >
          <Plus size={14} />
          {t('settings.remoteControl.awbHosts.add')}
        </button>
      )}
    </div>
  );
}
