/**
 * 设置·代码（照 Multica code-tab：code-vcs + pr-merge-status-row），只做 GitLab：
 * - 代码托管：连接表单（实例地址 + 需要 read_api 的令牌）、连接列表、Webhook 地址与只显示一次的密钥、轮换、断开；
 *   每个连接设「新建仓库放在哪个组」（项目资源「在 GitLab 上新建」建在这里，保存前控制面向 GitLab 查实）。
 *   连不上时在出错的输入框下面写中文原因（域名解析失败 / 连接超时 / 令牌无效等，见 connectErrorText），原始报错收进「详情」
 * - PR 与任务联动：MR 侧栏开关（vcs_pr_sidebar）、自动关联开关（vcs_auto_link）、数字员工提交带触发人的
 *   Co-authored-by 开关（vcs_co_author）、「PR 合并后，任务状态改为」（pr_merge_status）；还没连 GitLab 时
 *   自动关联开关旁写「未连接 GitLab，连上后生效」。三个开关缺省都开
 * owner/admin 可改，成员只读。数字员工推分支、开 MR 用它自己的 GitLab 账号（员工环境变量 GITLAB_TOKEN；令牌只发给这里连过的 GitLab）。
 */
import type { TFunction } from 'i18next';
import { Copy, KeyRound, Trash2 } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/lib/toast';
import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
import { cn } from '@/lib/utils';

import { TeamApiError, teamApi } from '../../api';
import { useStatusLabel } from '../../issues/pickers';
import { useTeamSpaceId } from '../../nav';
import { teamQueryClient } from '../../query/client';
import { vcsConnectionsOptions, vcsKeys } from '../../query/pageQueries';
import { statusListOptions } from '../../query/queries';
import { useSpace } from '../../spaces/useSpace';
import type { VcsConnection } from '../../vcs/types';
import { SettingsSection, SettingsTab } from './SettingsLayout';
import { SelectField } from '@/components/ui/select';

/** 合并能改到的分类与其内置状态；blocked 不算（合并不会把任务阻塞）。 */
const TARGET_CATEGORIES = [
  { category: 'started', builtIns: ['in_progress', 'in_review'] },
  { category: 'done', builtIns: ['done'] },
] as const;

export function mergeStatusValue(settings: Record<string, unknown> | undefined): string {
  const raw = settings?.pr_merge_status;
  if (raw === undefined || raw === null) return 'done';
  return typeof raw === 'string' && raw.trim() ? raw.trim().toLowerCase() : 'none';
}

export interface ConnectError {
  /** 哪个输入框下面显示 */
  field: 'url' | 'token';
  message: string;
  /** 服务端原文，收进「详情」 */
  detail?: string;
}

/** 连接 GitLab 失败的原因归类成一句中文（服务端只给英文原文 + 错误码）。 */
export function connectErrorText(t: TFunction, error: unknown, url: string): ConnectError {
  if (!(error instanceof TeamApiError)) return { field: 'url', message: t('code.connectError.unknown', { url }) };
  const detail = error.message;
  // 只看「cannot reach GitLab at <地址>: 」后面的原因，地址里的字不参与归类
  const raw = detail.toLowerCase().replace(/^cannot reach gitlab at \S+?: /, '');
  if (error.code === 'team_vcs_unauthorized') return { field: 'token', message: t('code.connectError.token'), detail };
  if (error.code === 'team_vcs_token_required') return { field: 'token', message: t('code.connectError.tokenRequired') };
  if (error.code === 'team_vcs_instance_invalid') return { field: 'url', message: t('code.connectError.invalidUrl'), detail };
  if (error.code !== 'team_vcs_unreachable') return { field: 'url', message: t('code.connectError.unknown', { url }), detail };
  const http = /http (\d{3})/.exec(raw);
  const kind =
    /name or service not known|nodename nor servname|getaddrinfo|temporary failure in name resolution|errno -[235]\b|errno 1100[14]/.test(raw)
      ? 'dns'
      : /timed out|timeout/.test(raw)
        ? 'timeout'
        : /connection refused|errno 111\b|errno 10061/.test(raw)
          ? 'refused'
          : /certificate|ssl|tls/.test(raw)
            ? 'tls'
            : http?.[1] === '404'
              ? 'notGitlab'
              : http
                ? 'http'
                : 'unreachable';
  return { field: 'url', message: t(`code.connectError.${kind}`, { url, code: http?.[1] }), detail };
}

async function copy(text: string, ok: string, failed: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(ok);
  } catch {
    toast.error(failed);
  }
}

const NO_CONNECTIONS: VcsConnection[] = [];
const NO_STATUSES: never[] = [];

export function CodeSettings() {
  const { t } = useTranslation('teamVcs');
  const { confirm } = useConfirmDialog();
  const statusLabel = useStatusLabel();
  const spaceId = useTeamSpaceId();
  const { space, refresh } = useSpace(spaceId);
  const base = `/team/v1/spaces/${encodeURIComponent(spaceId)}`;
  const connections = useQuery(vcsConnectionsOptions(spaceId), teamQueryClient).data ?? NO_CONNECTIONS;
  const statuses = useQuery(statusListOptions(spaceId), teamQueryClient).data ?? NO_STATUSES;
  const [revealed, setRevealed] = useState<VcsConnection | null>(null);
  const [form, setForm] = useState({ instance_url: '', access_token: '' });
  const [connectError, setConnectError] = useState<ConnectError | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = () => void teamQueryClient.invalidateQueries({ queryKey: vcsKeys.all(spaceId) });

  if (!space) return null;
  const canManage = space.role === 'owner' || space.role === 'admin';
  const settings = space.settings ?? {};

  const saveSettings = async (patch: Record<string, unknown>) => {
    setBusy('settings');
    try {
      await teamApi.patch(base, { settings: patch });
      refresh();
    } catch (error) {
      toast.error(error instanceof TeamApiError ? error.message : t('code.saveFailed'));
    } finally {
      setBusy(null);
    }
  };

  const edit = (patch: Partial<typeof form>) => {
    setForm({ ...form, ...patch });
    setConnectError(null);
  };

  const connect = async () => {
    setBusy('connect');
    setConnectError(null);
    try {
      const created = await teamApi.post<VcsConnection>(`${base}/vcs/connections`, {
        instance_url: form.instance_url.trim(),
        access_token: form.access_token.trim(),
      });
      setRevealed(created);
      setForm({ instance_url: '', access_token: '' });
      load();
    } catch (error) {
      // 不弹英文 toast：在出错的输入框下面写中文原因
      setConnectError(connectErrorText(t, error, form.instance_url.trim()));
    } finally {
      setBusy(null);
    }
  };

  const rotate = async (conn: VcsConnection) => {
    const ok = await confirm({
      title: t('code.rotateTitle'),
      description: t('code.rotateDesc'),
      confirmText: t('code.rotate'),
    });
    if (!ok) return;
    try {
      setRevealed(await teamApi.post<VcsConnection>(`/team/v1/vcs/connections/${encodeURIComponent(conn.id)}/rotate-webhook`));
    } catch {
      toast.error(t('code.rotateFailed'));
    }
  };

  const disconnect = async (conn: VcsConnection) => {
    const ok = await confirm({
      title: t('code.disconnectTitle'),
      description: t('code.disconnectDesc'),
      confirmText: t('code.disconnect'),
      confirmVariant: 'destructive',
    });
    if (!ok) return;
    try {
      await teamApi.del(`/team/v1/vcs/connections/${encodeURIComponent(conn.id)}`);
      if (revealed?.id === conn.id) setRevealed(null);
      load();
    } catch {
      toast.error(t('code.disconnectFailed'));
    }
  };

  // 状态库没取到时也给内置状态：服务端认内置 key
  const groups = TARGET_CATEGORIES.map(({ category, builtIns }) => {
    const listed = statuses
      .filter((s) => s.category === category && !s.archived_at && s.key !== 'blocked')
      .map((s) => ({ key: s.key, name: statusLabel(s) }));
    const missing = builtIns.filter((k) => !listed.some((s) => s.key === k)).map((k) => ({ key: k, name: statusLabel(undefined, k) }));
    return { category, options: [...missing, ...listed] };
  });
  const stored = mergeStatusValue(settings);
  const offered = groups.some((g) => g.options.some((o) => o.key === stored));
  const mergeValue = offered || statuses.length === 0 ? stored : 'none';

  return (
    <SettingsTab>
      <SettingsSection title={t('code.hostingTitle')}>
        {connections.length > 0 && (
          <ul className={cn(SETTINGS_CARD_CLASS, 'divide-y divide-[var(--settings-theme-card-border)]')}>
            {connections.map((conn) => (
              <li key={conn.id} className="flex items-center gap-3 px-4 py-3" data-testid="vcs-connection">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-13 font-medium">GitLab · {conn.instance_url}</div>
                  <div className="mt-0.5 text-12 text-muted-foreground">{t('code.connectedAs', { login: conn.account_login })}</div>
                  <RepoGroup conn={conn} canManage={canManage} onSaved={load} />
                  <div className="mt-1 flex items-center gap-1 text-12 text-muted-foreground">
                    <span className="min-w-0 truncate font-mono">{conn.webhook_url}</span>
                    <button type="button" aria-label={t('code.copyUrl')} className="shrink-0 hover:text-[var(--text-primary)]"
                      onClick={() => void copy(conn.webhook_url, t('code.copied'), t('code.copyFailed'))}>
                      <Copy className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
                {canManage && (
                  <>
                    <Button size="sm" variant="secondary" compact onClick={() => void rotate(conn)}>
                      <KeyRound className="mr-1 h-3.5 w-3.5" />
                      {t('code.rotate')}
                    </Button>
                    <Button size="sm" variant="secondary" tone="danger" compact aria-label={t('code.disconnect')} onClick={() => void disconnect(conn)}>
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
        {revealed?.webhook_secret && (
          <div className="flex flex-col gap-2 rounded-xl border border-[var(--warning-fg)] bg-[var(--warning-bg-soft)] p-4" data-testid="vcs-reveal">
            <div className="text-13 font-medium">{t('code.setupTitle')}</div>
            <p className="text-12 text-[var(--text-secondary)]">{t('code.setupDesc')}</p>
            {([['webhookUrl', revealed.webhook_url], ['webhookSecret', revealed.webhook_secret]] as const).map(([key, value]) => (
              <div key={key} className="flex items-center gap-2">
                <span className="w-28 shrink-0 text-12 text-muted-foreground">{t(`code.${key}`)}</span>
                <code className="min-w-0 flex-1 truncate rounded bg-[var(--surface-elevated)] px-2 py-1 font-mono text-12" data-testid={`vcs-${key}`}>
                  {value}
                </code>
                <Button size="sm" variant="secondary" compact onClick={() => void copy(value, t('code.copied'), t('code.copyFailed'))}>
                  {t('code.copy')}
                </Button>
              </div>
            ))}
            <p className="text-12 font-medium text-[var(--warning-fg)]">{t('code.secretWarning')}</p>
          </div>
        )}
        {canManage && (
          <div className={cn(SETTINGS_CARD_CLASS, 'flex flex-col gap-3 p-4')}>
            <div className="text-13 font-medium">{connections.length ? t('code.connectAnother') : t('code.connectTitle')}</div>
            <FormField label={t('code.instanceUrl')} error={connectError?.field === 'url' ? connectError.message : undefined}>
              {(control) => (
                <Input {...control} value={form.instance_url} placeholder="https://gitlab.example.com"
                  onChange={(instance_url) => edit({ instance_url })} />
              )}
            </FormField>
            {connectError?.field === 'url' && <ErrorDetail text={connectError.detail} />}
            <FormField label={t('code.token')} hint={t('code.tokenHint')}
              error={connectError?.field === 'token' ? connectError.message : undefined}>
              {(control) => (
                <Input {...control} secret mono value={form.access_token}
                  onChange={(access_token) => edit({ access_token })} />
              )}
            </FormField>
            {connectError?.field === 'token' && <ErrorDetail text={connectError.detail} />}
            <div className="flex justify-end">
              <Button size="sm" variant="cta" loading={busy === 'connect'}
                disabled={!form.instance_url.trim() || !form.access_token.trim() || busy !== null}
                onClick={() => void connect()}>
                {t('code.connect')}
              </Button>
            </div>
          </div>
        )}
      </SettingsSection>

      <SettingsSection title={t('code.linkingTitle')}>
        <div className={cn(SETTINGS_CARD_CLASS, 'divide-y divide-[var(--settings-theme-card-border)]')}>
          <div className="flex items-center gap-4 px-4 py-3">
            <div className="min-w-0 flex-1 text-13 font-medium">{t('code.prSidebar')}</div>
            <Switch
              checked={settings.vcs_pr_sidebar !== false}
              disabled={!canManage || busy !== null}
              aria-label={t('code.prSidebar')}
              onCheckedChange={(checked) => void saveSettings({ vcs_pr_sidebar: checked })}
            />
          </div>
          <div className="flex items-center gap-4 px-4 py-3">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <span className="text-13 font-medium">{t('code.autoLink')}</span>
                {connections.length === 0 && (
                  <span className="rounded-full bg-[var(--surface-chip)] px-2 py-0.5 text-12 text-[var(--text-secondary)]">
                    {t('code.notConnected')}
                  </span>
                )}
              </div>
            </div>
            <Switch
              checked={settings.vcs_auto_link !== false}
              disabled={!canManage || busy !== null}
              aria-label={t('code.autoLink')}
              onCheckedChange={(checked) => void saveSettings({ vcs_auto_link: checked })}
            />
          </div>
          <div className="flex items-center gap-4 px-4 py-3">
            <div className="min-w-0 flex-1">
              <div className="text-13 font-medium">{t('code.coAuthor')}</div>
              <div className="mt-0.5 text-12 text-muted-foreground">{t('code.coAuthorDesc')}</div>
            </div>
            <Switch
              checked={settings.vcs_co_author !== false}
              disabled={!canManage || busy !== null}
              aria-label={t('code.coAuthor')}
              onCheckedChange={(checked) => void saveSettings({ vcs_co_author: checked })}
            />
          </div>
          <div className="flex items-center gap-4 px-4 py-3">
            <div className="min-w-0 flex-1 text-13 font-medium">{t('code.mergeStatus')}</div>
            <SelectField
              className="w-44"
              ariaLabel={t('code.mergeStatus')}
              value={mergeValue}
              disabled={!canManage || busy !== null}
              onValueChange={(v) => v !== mergeValue && void saveSettings({ pr_merge_status: v })}
              options={[
                { value: 'none', label: t('code.mergeNone') },
                ...groups.flatMap((g) => g.options.map((o) => ({ value: o.key, label: o.name, group: t(`code.category.${g.category}`) }))),
              ]}
            />
          </div>
        </div>
      </SettingsSection>
    </SettingsTab>
  );
}

/** 连接失败的服务端原文，默认收起。 */
function ErrorDetail({ text }: { text?: string }) {
  const { t } = useTranslation('teamVcs');
  if (!text) return null;
  return (
    <details className="-mt-1 text-12 text-[var(--text-tertiary)]">
      <summary className="cursor-pointer select-none hover:text-[var(--text-secondary)]">{t('code.connectError.detail')}</summary>
      <pre className="mt-1 whitespace-pre-wrap break-all rounded-md bg-[var(--surface-chip)] px-2 py-1.5 font-mono">{text}</pre>
    </details>
  );
}

/** 连接的「新建仓库放在哪个组」：owner/admin 能改（保存时控制面先向 GitLab 查这个组在不在），成员只看。 */
function RepoGroup({ conn, canManage, onSaved }: { conn: VcsConnection; canManage: boolean; onSaved: () => void }) {
  const { t } = useTranslation('teamVcs');
  const [value, setValue] = useState(conn.repo_namespace);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => setValue(conn.repo_namespace), [conn.repo_namespace]);

  if (!canManage) {
    return (
      <div className="mt-0.5 text-12 text-muted-foreground" data-testid="vcs-repo-group">
        {t('code.repoGroup')} · {conn.repo_namespace || t('code.repoGroupNone')}
      </div>
    );
  }
  const save = async () => {
    setBusy(true);
    setError('');
    try {
      await teamApi.patch(`/team/v1/vcs/connections/${encodeURIComponent(conn.id)}`, { repo_namespace: value.trim() });
      toast.success(t('code.repoGroupSaved'));
      onSaved();
    } catch (e) {
      const code = e instanceof TeamApiError ? e.code : '';
      setError(code === 'team_gitlab_namespace_not_found' ? t('code.repoGroupNotFound') : e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mt-2" data-testid="vcs-repo-group">
      <FormField label={t('code.repoGroup')} hint={t('code.repoGroupHint')} error={error || undefined}>
        {(control) => (
          <div className="flex items-center gap-2">
            <Input {...control} mono value={value} placeholder="beatrice-projects" onChange={(v) => { setValue(v); setError(''); }} />
            <Button size="sm" variant="secondary" compact loading={busy} disabled={busy || value.trim() === conn.repo_namespace}
              onClick={() => void save()}>
              {t('code.repoGroupSave')}
            </Button>
          </div>
        )}
      </FormField>
    </div>
  );
}
