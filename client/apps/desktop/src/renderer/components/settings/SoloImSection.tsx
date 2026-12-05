import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { ArrowLeft, ChevronRight, Zap } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { ChannelMark, ConnectionChip } from '@/features/team/channels/ChannelParts';
import { useProjectPickerOptions } from '@/hooks/useProjectPickerOptions';
import { useAwbRemoteCatalog } from '@/hooks/useAwbRemoteCatalog';
import type { SoloImConnection, SoloImPlatform, SoloImRouting, SoloImSettings } from '../../../shared/soloIm';

type Platform = SoloImSettings['platforms'][number];
type Page = 'home' | 'routing' | SoloImPlatform;
const PANEL = 'min-w-0 rounded-xl border border-[var(--settings-theme-card-border)]';
const SELECT = 'h-9 w-full min-w-0 rounded-lg border bg-transparent px-3 text-13';

function SoloChannelMark({ type }: { type: SoloImPlatform }) {
  return type === 'dingtalk'
    ? (
        <span aria-hidden className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--surface-chip)]">
          <Zap size={18} className="shrink-0 text-[var(--text-secondary)]" />
        </span>
      )
    : <ChannelMark type={type} />;
}

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function SetupGuide({ platform }: { platform: Platform }) {
  const { t } = useTranslation('teamChannels');
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState(false);
  return (
    <details className="border-t border-[var(--settings-theme-card-border)] pt-3 text-13">
      <summary className="cursor-pointer font-medium">{t('solo.setupGuide')}</summary>
      <p className="mt-2 text-muted-foreground">{t(`connectHint.${platform.type}`)}</p>
      {platform.callback_url && (
        <div className="mt-2 flex min-w-0 flex-wrap items-center gap-2">
          <code className="min-w-0 flex-1 select-all break-all rounded-md bg-[var(--surface-chip)] px-2 py-1 text-12">
            {platform.callback_url}
          </code>
          <Button type="button" variant="secondary" onClick={async () => {
            try {
              await navigator.clipboard.writeText(platform.callback_url);
              setCopied(true);
              setError(false);
            } catch { setError(true); }
          }}>{t(copied ? 'solo.copied' : 'solo.copyCallback')}</Button>
        </div>
      )}
      {error && <p role="alert" className="mt-2 text-[var(--error-fg)]">{t('solo.copyFailed')}</p>}
    </details>
  );
}

function ConnectionForm({ platform, routing, openRouting, onConnected }: {
  platform: Platform;
  routing: SoloImRouting;
  openRouting(): void;
  onConnected(connection: SoloImConnection): void;
}) {
  const { t } = useTranslation('teamChannels');
  const [values, setValues] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const ready = routing.working_dir && platform.fields.every(field => (values[field.key] ?? '').trim().length >= field.min_len);

  async function connect(event: FormEvent) {
    event.preventDefault();
    if (!ready || busy) return;
    setBusy(true);
    setError('');
    try {
      onConnected(await window.electronAPI.soloIm.connect({
        ...routing, channel_type: platform.type,
        config: Object.fromEntries(platform.fields.map(field => [field.key, values[field.key].trim()])),
      }));
    } catch (reason) {
      setError(messageOf(reason, t('connectFailed')));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className={`${PANEL} flex flex-col gap-3 p-4`} onSubmit={connect}>
      {platform.fields.map(field => {
        const label = field.key === 'app_key' ? 'Client ID' : field.key === 'app_secret' ? 'Client Secret' : t(`field.${field.key}`);
        return (
          <FormField key={field.key} label={label} required>
            {control => (
              <Input {...control} secret={field.secret} mono maxLength={field.key === 'app_key' ? 128 : 1024}
                placeholder={label} value={values[field.key] ?? ''}
                onChange={value => setValues(previous => ({ ...previous, [field.key]: value }))} />
            )}
          </FormField>
        );
      })}
      {!routing.working_dir && (
        <Button type="button" variant="secondary" onClick={openRouting}>{t('solo.chooseProject')}</Button>
      )}
      {error && <p role="alert" className="break-words text-13 text-[var(--error-fg)]">{error}</p>}
      <Button type="submit" size="lg" disabled={!ready} loading={busy}>{t('connect')}</Button>
      <SetupGuide platform={platform} />
    </form>
  );
}

function Pairing({ connection, refresh }: { connection: SoloImConnection; refresh(): Promise<void> }) {
  const { t } = useTranslation('teamChannels');
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function copy() {
    if (busy) return;
    setBusy(true);
    setError('');
    setCopied(false);
    try {
      const pairing = await window.electronAPI.soloIm.pairing(connection.id);
      await navigator.clipboard.writeText(pairing.message);
      setCopied(true);
    } catch {
      setError(t('solo.pairingFailed'));
      await refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <h4 className="text-14 font-medium">{t('solo.waitingForBinding')}</h4>
      <p className="text-13 text-muted-foreground">{t('solo.bindHint')}</p>
      <Button variant="secondary" loading={busy} onClick={() => void copy()}>
        {t(copied ? 'solo.copyNewBinding' : 'solo.copyBinding')}
      </Button>
      {copied && <p role="status" className="text-13">{t('solo.bindingCopied')}</p>}
      {error && <p role="alert" className="text-13 text-[var(--error-fg)]">{error}</p>}
    </div>
  );
}

function RoutingForm({ type, initial, projects, connected, save }: {
  type: SoloImPlatform;
  initial: SoloImRouting;
  projects: ReturnType<typeof useProjectPickerOptions>;
  connected: boolean;
  save(value: SoloImRouting): Promise<void>;
}) {
  const { t } = useTranslation('teamChannels');
  const [value, setValue] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<'saved' | 'error'>();
  const { capabilities } = useAwbRemoteCatalog(undefined, value.engine);
  const models = capabilities?.availableModels ?? [];
  const projectExists = projects.some(project => project.path === value.working_dir);

  function update(next: SoloImRouting) {
    setStatus(undefined);
    setValue(next);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !projectExists) return;
    setBusy(true);
    try {
      await save(value);
      setStatus('saved');
    } catch { setStatus('error'); }
    finally { setBusy(false); }
  }

  return (
    <form onSubmit={submit} className={`${PANEL} flex flex-col gap-3 p-4`}>
      <h3 className="text-14 font-medium">{t(`platform.${type}`)}</h3>
      <FormField label={t('solo.project')} required>
        {({ error: _error, ...control }) => (
          <select {...control} className={SELECT} value={value.working_dir}
            onChange={event => update({ ...value, working_dir: event.target.value })}>
            <option value="" disabled>{t('solo.chooseProject')}</option>
            {value.working_dir && !projectExists && <option disabled value={value.working_dir}>{value.working_dir}</option>}
            {projects.map(project => <option key={project.path} value={project.path}>{project.name}</option>)}
          </select>
        )}
      </FormField>
      <FormField label={t('solo.engine')}>
        {({ error: _error, ...control }) => (
          <select {...control} className={SELECT} value={value.engine}
            onChange={event => update({ ...value, engine: event.target.value === 'codex' ? 'codex' : 'claude-code', model: null })}>
            <option value="claude-code">Claude Code</option>
            <option value="codex">Codex</option>
          </select>
        )}
      </FormField>
      <FormField label={t('solo.model')}>
        {({ error: _error, ...control }) => (
          <select {...control} className={SELECT} value={value.model ?? ''}
            onChange={event => update({ ...value, model: event.target.value || null })}>
            <option value="">{t('solo.defaultModel')}</option>
            {value.model && !models.some(model => model.id === value.model) &&
              <option value={value.model} disabled>{value.model}</option>}
            {models.map(model => <option key={model.id} value={model.id}>{model.displayName}</option>)}
          </select>
        )}
      </FormField>
      <div><Button type="submit" loading={busy} disabled={!projectExists}>{t(connected ? 'solo.save' : 'solo.applyRouting')}</Button></div>
      {status === 'saved' && <p role="status" className="text-13">{t(connected ? 'solo.saved' : 'solo.routingApplied')}</p>}
      {status === 'error' && <p role="alert" className="text-13 text-[var(--error-fg)]">{t('solo.saveFailed')}</p>}
    </form>
  );
}

export function SoloImSection() {
  const { t } = useTranslation('teamChannels');
  const { confirm } = useConfirmDialog();
  const navigate = useNavigate();
  const projects = useProjectPickerOptions();
  const [page, setPage] = useState<Page>('home');
  const [routingBack, setRoutingBack] = useState<Page>('home');
  const [drafts, setDrafts] = useState<Partial<Record<SoloImPlatform, SoloImRouting>>>({});
  const [settings, setSettings] = useState<SoloImSettings>();
  const [error, setError] = useState(false);
  const [disconnectError, setDisconnectError] = useState(false);

  const refresh = useCallback(async () => {
    try {
      setSettings(await window.electronAPI.soloIm.settings());
      setError(false);
    } catch { setError(true); }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), 8_000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  function openRouting(from: Page) {
    setRoutingBack(from);
    setPage('routing');
  }

  const types = new Set(settings?.platforms.map(platform => platform.type));
  settings?.connections.forEach(connection => types.add(connection.channel_type));
  const connectionFor = (type: SoloImPlatform) => settings?.connections.find(item => item.channel_type === type);
  const platformFor = (type: SoloImPlatform) => settings?.platforms.find(item => item.type === type);
  function routingFor(type: SoloImPlatform): SoloImRouting {
    const value = drafts[type] ?? connectionFor(type);
    return value
      ? { working_dir: value.working_dir, engine: value.engine, model: value.model }
      : { working_dir: '', engine: 'claude-code', model: null };
  }

  async function saveRouting(type: SoloImPlatform, value: SoloImRouting) {
    const connection = connectionFor(type);
    if (connection) {
      await window.electronAPI.soloIm.configure(connection.id, value);
      await refresh();
    } else {
      setDrafts(previous => ({ ...previous, [type]: value }));
    }
  }

  async function disconnect(connection: SoloImConnection) {
    if (!await confirm({
      title: t('disconnectTitle', { platform: t(`platform.${connection.channel_type}`) }),
      description: t('solo.disconnectDesc'), confirmText: t('disconnect'), confirmVariant: 'destructive',
    })) return;
    setDisconnectError(false);
    try {
      await window.electronAPI.soloIm.disconnect(connection.id);
      await refresh();
    } catch { setDisconnectError(true); }
  }

  const platform = page === 'home' || page === 'routing' ? undefined : platformFor(page);
  const connection = page === 'home' || page === 'routing' ? undefined : connectionFor(page);
  const heading = page === 'home' ? t('solo.title') : page === 'routing' ? t('solo.routing')
    : connection ? t(`platform.${page}`) : t('connectTitle', { platform: t(`platform.${page}`) });

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <div className="flex items-center gap-2">
        {page !== 'home' && (
          <Button variant="secondary" tone="quiet" aria-label={t('solo.back')}
            onClick={() => setPage(page === 'routing' ? routingBack : 'home')}><ArrowLeft size={16} /></Button>
        )}
        <h2 className="text-20 font-semibold">{heading}</h2>
      </div>
      {error && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-13">
          {t('solo.loadFailed')}
          <Button variant="secondary" onClick={() => void refresh()}>{t('solo.retry')}</Button>
        </div>
      )}
      {page === 'home' && settings && (
        types.size ? (
          <>
            <section aria-label={t('solo.choosePlatform')}>
              <h3 className="mb-2 text-14 font-medium">{t('solo.choosePlatform')}</h3>
              <div className={`${PANEL} divide-y divide-[var(--settings-theme-card-border)] px-4`}>
                {[...types].map(type => {
                  const current = connectionFor(type);
                  return (
                    <button key={type} type="button" className="flex w-full min-w-0 items-center gap-3 py-4 text-left"
                      onClick={() => setPage(type)}>
                      <SoloChannelMark type={type} />
                      <span className="min-w-0 flex-1">
                        <span className="block text-14 font-medium">{t(`platform.${type}`)}</span>
                        <span className="block truncate text-12 text-muted-foreground">
                          {current?.bot_name || t(current?.bound ? 'solo.bound' : current ? 'solo.waitingForBinding' : 'notConnected')}
                        </span>
                      </span>
                      {current && platformFor(type) && <ConnectionChip connection={current.connection} />}
                      <ChevronRight size={16} className="shrink-0 text-muted-foreground" />
                    </button>
                  );
                })}
              </div>
            </section>
            <button type="button" className={`${PANEL} flex items-center justify-between gap-3 p-4 text-left text-14 font-medium`}
              onClick={() => openRouting('home')}>
              {t('solo.routing')}<ChevronRight size={16} className="shrink-0 text-muted-foreground" />
            </button>
          </>
        ) : <p className="text-13 text-muted-foreground">{t('solo.disabled')}</p>
      )}
      {page === 'routing' && [...types].map(type => (
        <RoutingForm key={type} type={type} initial={routingFor(type)} projects={projects} connected={Boolean(connectionFor(type))}
          save={value => saveRouting(type, value)} />
      ))}
      {page !== 'home' && page !== 'routing' && (
        connection ? (
          <section className={`${PANEL} flex flex-col gap-4 p-4`}>
            <div className="flex min-w-0 flex-wrap items-center gap-3">
              <SoloChannelMark type={page} />
              <h3 className="min-w-0 flex-1 truncate text-14 font-medium" title={connection.bot_name}>
                {connection.bot_name || t(`platform.${page}`)}
              </h3>
              {platform ? <ConnectionChip connection={connection.connection} /> : t('solo.disabled')}
            </div>
            {connection.bound ? <p className="text-13">{t('solo.bound')}</p>
              : platform && <Pairing key={connection.id} connection={connection} refresh={refresh} />}
            <p className="text-13 text-muted-foreground">
              {t(connection.this_device ? 'solo.thisDevice' : 'solo.otherDevice')} · {t(connection.device_online ? 'solo.online' : 'solo.offline')}
            </p>
            <div className="flex flex-wrap gap-2">
              {connection.recent_session_id && (
                <Button variant="secondary" onClick={() => navigate(`/cc-agent/${connection.recent_session_id}`)}>
                  {t('solo.openConversation')}
                </Button>
              )}
              <Button variant="secondary" onClick={() => void disconnect(connection)}>{t('disconnect')}</Button>
            </div>
            {disconnectError && <p role="alert" className="text-13 text-[var(--error-fg)]">{t('disconnectFailed')}</p>}
            {platform && <SetupGuide platform={platform} />}
          </section>
        ) : platform && (
          <ConnectionForm key={page} platform={platform} routing={routingFor(page)} openRouting={() => openRouting(page)}
            onConnected={instance => {
              setDrafts(previous => ({ ...previous, [page]: undefined }));
              setSettings(previous => previous && { ...previous, connections: [...previous.connections, instance] });
              void refresh();
            }} />
        )
      )}
    </div>
  );
}
