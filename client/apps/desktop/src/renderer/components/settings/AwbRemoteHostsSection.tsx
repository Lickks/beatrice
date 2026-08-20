/**
 * AwbRemoteHostsSection — 「远程主机」面板（AWB 产品模式）。
 *
 * 数据源是 Beatrice Server 上的当前 operator HOME（$HOME/.ssh/hosts.json +
 * keys/），经 AWB RPC 读写，不读本机桌面 ~/.ssh。Claude（cc-mgr）在节点上以
 * 该 operator 身份跑 beatrice_ssh MCP，也读同一份目录 —— 所以设置页加的主机
 * 正是 Claude 能连的那批，天然按 operator 隔离。
 */

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus, Server, Trash2, KeyRound, Loader2 } from 'lucide-react';

import { toast } from '@/lib/toast';

type AwbHost =
  | { id: string; name: string; host: string; port: number; user: string; key: string }
  | undefined;

interface Raw {
  hosts?: Array<Record<string, unknown>>;
}

function asHosts(raw: unknown): Array<NonNullable<AwbHost>> {
  const r = raw as Raw | undefined;
  const list = Array.isArray(r?.hosts) ? r.hosts : [];
  const out: Array<NonNullable<AwbHost>> = [];
  for (const item of list) {
    const id = String(item?.id ?? '').trim();
    if (!id) continue;
    out.push({
      id,
      name: String(item?.name ?? '').trim(),
      host: String(item?.host ?? '').trim(),
      port: Number(item?.port ?? 22),
      user: String(item?.user ?? '').trim(),
      key: String(item?.key ?? '').trim(),
    });
  }
  return out;
}

async function rpc(method: string, params?: Record<string, unknown>): Promise<unknown> {
  const res = await window.electronAPI.awb.rpc(method, params);
  return (res as { result?: unknown }).result;
}

function Field({
  label,
  value,
  onChange,
  type = 'text',
  placeholder,
  textarea,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  type?: string;
  placeholder?: string;
  textarea?: boolean;
}) {
  const base =
    'w-full rounded border border-[var(--border-default)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-13 ' +
    'text-[var(--text-primary)] outline-none focus:border-[var(--accent)]';
  return (
    <label className="flex flex-col gap-1">
      <span className="text-12 text-[var(--text-tertiary)]">{label}</span>
      {textarea ? (
        <textarea
          className={`${base} h-20 resize-y font-mono`}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
        />
      ) : (
        <input
          className={base}
          type={type === 'password' ? 'password' : type}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
        />
      )}
    </label>
  );
}

export function AwbRemoteHostsSection() {
  const { t } = useTranslation();
  const [hosts, setHosts] = useState<Array<NonNullable<AwbHost>>>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [busyRemove, setBusyRemove] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);

  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [remoteHost, setRemoteHost] = useState('');
  const [port, setPort] = useState('22');
  const [user, setUser] = useState('');
  const [privateKey, setPrivateKey] = useState('');

  const refresh = useCallback(async () => {
    try {
      setLoading(true);
      setHosts(asHosts(await rpc('ssh_host_list')));
    } catch (e) {
      toast.info(String(e instanceof Error ? e.message : e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const resetForm = () => {
    setId('');
    setName('');
    setRemoteHost('');
    setPort('22');
    setUser('');
    setPrivateKey('');
  };

  const onSubmit = async (ev: FormEvent) => {
    ev.preventDefault();
    if (!id.trim() || !remoteHost.trim()) {
      toast.info('id 和 host 必填');
      return;
    }
    if (!privateKey.trim()) {
      toast.info('私钥必填');
      return;
    }
    try {
      setSaving(true);
      await rpc('ssh_host_add', {
        id: id.trim(),
        name: name.trim(),
        host: remoteHost.trim(),
        port: Number(port) || 22,
        user: user.trim(),
        private_key: privateKey,
      });
      toast.info('已添加主机');
      resetForm();
      setShowForm(false);
      await refresh();
    } catch (e) {
      toast.info(String(e instanceof Error ? e.message : e));
    } finally {
      setSaving(false);
    }
  };

  const remove = async (hostId: string) => {
    try {
      setBusyRemove(hostId);
      await rpc('ssh_host_remove', { id: hostId });
      await refresh();
    } catch (e) {
      toast.info(String(e instanceof Error ? e.message : e));
    } finally {
      setBusyRemove(null);
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <p className="text-13 leading-[1.5] text-[var(--settings-section-desc)]">
        {t('settings.remoteControl.awbHosts.description')}
      </p>

      {loading ? (
        <div className="flex items-center gap-2 text-13 text-[var(--text-tertiary)]">
          <Loader2 size={14} className="animate-spin" />
          {t('common.loading')}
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
                <div className="flex items-center gap-2">
                  <span className="truncate text-13 font-medium text-[var(--text-primary)]">
                    {h.name || h.id}
                  </span>
                  {h.name !== h.id ? (
                    <span className="shrink-0 rounded bg-[var(--bg-muted)] px-1.5 text-11 text-[var(--text-tertiary)]">
                      {h.id}
                    </span>
                  ) : null}
                </div>
                <div className="truncate text-12 text-[var(--text-tertiary)]">
                  {h.user ? `${h.user}@` : ''}
                  {h.host}:{h.port}
                  <KeyRound size={11} className="ml-1 inline" />
                </div>
              </div>
              <button
                type="button"
                className="shrink-0 text-[var(--text-tertiary)] transition-colors hover:text-[var(--danger)]"
                onClick={() => void remove(h.id)}
                disabled={busyRemove === h.id}
                aria-label={`remove ${h.name || h.id}`}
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
        <form onSubmit={(ev) => void onSubmit(ev)} className="flex flex-col gap-2.5">
          <div className="grid grid-cols-2 gap-2.5">
            <Field label="ID（别名）" value={id} onChange={setId} placeholder="web-1" />
            <Field label="名称" value={name} onChange={setName} placeholder="Web 1" />
          </div>
          <div className="grid grid-cols-[1fr_88px] gap-2.5">
            <Field label="主机地址" value={remoteHost} onChange={setRemoteHost} placeholder="10.0.0.1" />
            <Field label="端口" value={port} onChange={setPort} type="number" />
          </div>
          <Field label="登录用户" value={user} onChange={setUser} placeholder="deploy" />
          <Field
            label="私钥（粘贴 OPENSSH 私钥内容）"
            value={privateKey}
            onChange={setPrivateKey}
            textarea
            placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
          />
          <div className="flex items-center gap-2">
            <button
              type="submit"
              disabled={saving}
              className="rounded bg-[var(--accent)] px-3 py-1.5 text-13 font-medium text-white disabled:opacity-50"
            >
              {saving ? t('common.saving') : t('settings.remoteControl.awbHosts.save')}
            </button>
            <button
              type="button"
              className="rounded px-3 py-1.5 text-13 text-[var(--text-tertiary)] hover:text-[var(--text-primary)]"
              onClick={() => {
                setShowForm(false);
                resetForm();
              }}
            >
              {t('common.cancel')}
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
