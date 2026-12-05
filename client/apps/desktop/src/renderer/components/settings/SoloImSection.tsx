import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { ChannelMark, ConnectionChip } from '@/features/team/channels/ChannelParts';
import { useProjectPickerOptions } from '@/hooks/useProjectPickerOptions';
import type { SoloImConnection, SoloImEngine, SoloImPlatform, SoloImSettings } from '../../../shared/soloIm';

function ConnectionForm({ platform, onConnected }: {
  platform: SoloImSettings['platforms'][number];
  onConnected(connection: SoloImConnection): void;
}) {
  const { t } = useTranslation('teamChannels');
  const projects = useProjectPickerOptions();
  const [values, setValues] = useState<Record<string, string>>({});
  const [workingDir, setWorkingDir] = useState('');
  const [engine, setEngine] = useState<SoloImEngine>('claude-code');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const ready = workingDir && platform.fields.every(field => (values[field.key] ?? '').trim().length >= field.min_len);

  async function connect(event: FormEvent) {
    event.preventDefault();
    if (!ready || busy) return;
    setBusy(true);
    setError('');
    try {
      const connection = await window.electronAPI.soloIm.connect({
        channel_type: platform.type, working_dir: workingDir, engine,
        config: Object.fromEntries(platform.fields.map(field => [field.key, values[field.key].trim()])),
      });
      setValues({});
      onConnected(connection);
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : '';
      setError(message ? `${t('connectFailed')} · ${message}` : t('connectFailed'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="flex max-w-xl flex-col gap-3" onSubmit={connect}>
      <p className="text-13 text-muted-foreground">{t(`connectHint.${platform.type}`)}</p>
      {platform.callback_url && (
        <div className="flex min-w-0 items-center gap-2">
          <code className="min-w-0 flex-1 select-all break-all rounded-md bg-[var(--surface-chip)] px-2 py-1 text-12">
            {platform.callback_url}
          </code>
          <Button type="button" variant="secondary" onClick={async () => {
            try {
              await navigator.clipboard.writeText(platform.callback_url);
              setCopied(true);
            } catch {
              setError(t('solo.copyFailed'));
            }
          }}>{t(copied ? 'solo.copied' : 'solo.copyCallback')}</Button>
        </div>
      )}
      {platform.fields.map(field => (
        <FormField key={field.key} label={t(`field.${field.key}`)}>
          {control => (
            <Input {...control} secret={field.secret} mono maxLength={field.key === 'app_key' ? 128 : 1024} value={values[field.key] ?? ''}
              onChange={value => setValues(previous => ({ ...previous, [field.key]: value }))} />
          )}
        </FormField>
      ))}
      <FormField label={t('solo.project')}>
        {({ error: _error, ...control }) => (
          <select {...control} className="h-8 w-full rounded-md border bg-transparent px-2" value={workingDir}
            onChange={event => setWorkingDir(event.target.value)}>
            <option value="" disabled>{t('solo.chooseProject')}</option>
            {projects.map(project => <option key={project.path} value={project.path}>{project.name}</option>)}
          </select>
        )}
      </FormField>
      <FormField label={t('solo.engine')}>
        {({ error: _error, ...control }) => (
          <select {...control} className="h-8 w-full rounded-md border bg-transparent px-2" value={engine}
            onChange={event => setEngine(event.target.value === 'codex' ? 'codex' : 'claude-code')}>
            <option value="claude-code">Claude Code</option>
            <option value="codex">Codex</option>
          </select>
        )}
      </FormField>
      {error && <p role="alert" className="break-words text-13 text-[var(--error-fg)]">{error}</p>}
      <div><Button type="submit" disabled={!ready || busy}>{t('connect')}</Button></div>
    </form>
  );
}

export function SoloImSection() {
  const { t } = useTranslation('teamChannels');
  const { confirm } = useConfirmDialog();
  const navigate = useNavigate();
  const projects = useProjectPickerOptions();
  const [settings, setSettings] = useState<SoloImSettings>();
  const [error, setError] = useState(false);
  const [disconnectError, setDisconnectError] = useState(false);
  const refresh = useCallback(async () => {
    try {
      setSettings(await window.electronAPI.soloIm.settings());
      setError(false);
    } catch {
      setError(true);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), 8_000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  async function disconnect(connection: SoloImConnection) {
    if (!await confirm({
      title: t('disconnectTitle', { platform: t(`platform.${connection.channel_type}`) }),
      description: t('solo.disconnectDesc'), confirmText: t('disconnect'), confirmVariant: 'destructive',
    })) return;
    setDisconnectError(false);
    try {
      await window.electronAPI.soloIm.disconnect(connection.id);
      await refresh();
    } catch {
      setDisconnectError(true);
    }
  }

  const platforms = new Set<SoloImPlatform>(settings?.platforms.map(platform => platform.type));
  settings?.connections.forEach(connection => platforms.add(connection.channel_type));
  return (
    <div className="flex flex-col gap-4">
      {error && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-13">
          {t('solo.loadFailed')}
          <Button variant="secondary" onClick={() => void refresh()}>{t('solo.retry')}</Button>
        </div>
      )}
      {disconnectError && <p role="alert" className="text-13 text-[var(--error-fg)]">{t('disconnectFailed')}</p>}
      {!error && settings && platforms.size === 0 && <p className="text-13 text-muted-foreground">{t('solo.disabled')}</p>}
      {[...platforms].map(type => {
        const platform = settings?.platforms.find(item => item.type === type);
        const connection = settings?.connections.find(item => item.channel_type === type);
        const project = projects.find(item => item.path === connection?.working_dir);
        return (
          <section key={type} className="flex min-w-0 flex-col gap-4 rounded-xl border border-[var(--settings-theme-card-border)] p-4">
            <div className="flex min-w-0 flex-wrap items-center gap-3">
              <ChannelMark type={type} />
              <div className="min-w-0 flex-1">
                <h3 className="text-14 font-medium">{t(`platform.${type}`)}</h3>
                {connection?.bot_name && <p title={connection.bot_name} className="truncate text-12 text-muted-foreground">{connection.bot_name}</p>}
              </div>
              {connection && platform && <ConnectionChip connection={connection.connection} />}
              {connection && !platform && <span className="text-12 text-muted-foreground">{t('solo.disabled')}</span>}
              {!connection && <span className="text-12 text-muted-foreground">{t('notConnected')}</span>}
            </div>
            {connection ? (
              <>
                <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-13">
                  <dt className="text-muted-foreground">{t('solo.account')}</dt>
                  <dd>{t(connection.bound ? 'solo.bound' : 'solo.bindHint')}</dd>
                  <dt className="text-muted-foreground">{t('solo.project')}</dt>
                  <dd title={connection.working_dir} className="truncate">{project?.name ?? connection.working_dir}</dd>
                  <dt className="text-muted-foreground">{t('solo.engine')}</dt>
                  <dd>{connection.engine === 'codex' ? 'Codex' : 'Claude Code'}</dd>
                  <dt className="text-muted-foreground">{t('solo.device')}</dt>
                  <dd>{t(connection.this_device ? 'solo.thisDevice' : 'solo.otherDevice')} · {t(connection.device_online ? 'solo.online' : 'solo.offline')}</dd>
                </dl>
                <div className="flex flex-wrap gap-2">
                  {connection.recent_session_id && (
                    <Button variant="secondary" onClick={() => navigate(`/cc-agent/${connection.recent_session_id}`)}>
                      {t('solo.openConversation')}
                    </Button>
                  )}
                  <Button variant="secondary" onClick={() => void disconnect(connection)}>{t('disconnect')}</Button>
                </div>
              </>
            ) : platform && (
              <ConnectionForm platform={platform} onConnected={instance => {
                setSettings(previous => previous && { ...previous, connections: [...previous.connections, instance] });
                void refresh();
              }} />
            )}
          </section>
        );
      })}
    </div>
  );
}
