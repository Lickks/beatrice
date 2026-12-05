import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { ArrowLeft, ChevronDown, ChevronRight, Eye, EyeOff, Plus, Zap } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { ModelSelector } from '@/components/new-chat/ModelSelector';
import { PermissionSelector } from '@/components/new-chat/PermissionSelector';
import { AwbCreateProjectDialog } from '@/components/awb/AwbCreateProjectDialog';
import { SoloProjectActionLabel } from '@/components/awb/SoloProjectActionLabel';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { AwbSshBrowseDialog } from './AwbSshBrowseDialog';
import { parseAwbSshBrowseHosts, type AwbSshBrowseHost } from './awbSshBrowse';
import { cn } from '@/lib/utils';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { ChannelMark, ConnectionChip } from '@/features/team/channels/ChannelParts';
import { importLocalProjectToAwb } from '@/lib/awbImportLocalProject';
import { toast } from '@/lib/toast';
import { refreshKnownAwbProjects } from '@/hooks/useKnownAwbProjects';
import { useProjectPickerOptions } from '@/hooks/useProjectPickerOptions';
import { useAwbRemoteCatalog } from '@/hooks/useAwbRemoteCatalog';
import { isImDefaultEffort } from '../../../shared/imDefaultSettings';
import type { SoloImConnection, SoloImPlatform, SoloImProjectPreference, SoloImSettings } from '../../../shared/soloIm';

type Platform = SoloImSettings['platforms'][number];
type Page = 'home' | 'routing' | SoloImPlatform;
const PANEL = 'min-w-0 rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)]';
const DIALOGUE = 'awb://default';
const IM_PERMISSIONS = ['ask', 'acceptEdits', 'auto', 'bypassPermissions'] as const;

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
  const { t: common } = useTranslation();
  const [guideOpen, setGuideOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState(false);
  const dingTalk = platform.type === 'dingtalk';
  const guideSteps = [1, 2, 3, 4].map(step => common(`settings.dingtalkBot.guide.step${step}`));

  return (
    <div className="border-t border-[var(--settings-theme-card-border)] pt-3">
      <button type="button"
        onClick={() => setGuideOpen((value) => !value)}
        className="flex w-full items-center justify-between bg-transparent p-0 text-left"
        aria-expanded={guideOpen}
      >
        <span className="text-13 font-medium text-[var(--settings-section-title)]">
          {dingTalk ? common('settings.dingtalkBot.guide.title') : t('solo.setupGuide')}
        </span>
        <span className="text-[var(--settings-section-desc)]">
          {guideOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
        </span>
      </button>
      {guideOpen && (
        <div className="mt-3 flex flex-col gap-2 text-12 leading-[1.6] text-[var(--settings-section-desc)]">
          {dingTalk ? (
            <>
              {guideSteps.map((step, index) => (
                <div key={step} className="flex gap-2">
                  <span className="font-medium text-[var(--settings-section-title)]">{index + 1}.</span>
                  <span>{step}</span>
                </div>
              ))}
              <button type="button"
                onClick={() => window.electronAPI.openExternal?.('https://open-dev.dingtalk.com/')}
                className="mt-1 w-fit bg-transparent p-0 text-12 font-medium text-[var(--settings-source-link)] underline underline-offset-2"
              >
                {common('settings.dingtalkBot.guide.openPortal')}
              </button>
            </>
          ) : <p>{t('connectHint.weaver')}</p>}
          {platform.callback_url && (
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <code className="min-w-0 flex-1 select-all break-all rounded-md bg-[var(--surface-chip)] px-2 py-1">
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
          {error && <p role="alert" className="text-[var(--error-fg)]">{t('solo.copyFailed')}</p>}
        </div>
      )}
    </div>
  );
}

function ConnectionForm({ platform, onConnected }: {
  platform: Platform;
  onConnected(connection: SoloImConnection): void;
}) {
  const { t } = useTranslation('teamChannels');
  const [values, setValues] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const { t: common } = useTranslation();
  const [visibleSecrets, setVisibleSecrets] = useState<Record<string, boolean>>({});
  const ready = platform.fields.every(field => (values[field.key] ?? '').trim().length >= field.min_len);

  async function connect(event: FormEvent) {
    event.preventDefault();
    if (!ready || busy) return;
    setBusy(true);
    setError('');
    try {
      onConnected(await window.electronAPI.soloIm.connect({
        working_dir: DIALOGUE, engine: 'claude-code', model: null, channel_type: platform.type,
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
        const placeholder = field.key === 'app_key' ? common('settings.dingtalkBot.appKeyPlaceholder')
          : field.key === 'app_secret' ? common('settings.dingtalkBot.appSecretPlaceholder') : label;
        const showSecret = Boolean(visibleSecrets[field.key]);
        return (
          <FormField key={field.key} label={<span className="text-12 font-medium text-[var(--settings-section-desc)]">{label}</span>} required>
            {({ error: _error, ...control }) => (
              <div className="relative">
                <input {...control} type={field.secret && !showSecret ? 'password' : 'text'}
                  value={values[field.key] ?? ''} placeholder={placeholder}
                  onChange={event => setValues(previous => ({ ...previous, [field.key]: event.target.value }))}
                  maxLength={field.key === 'app_key' ? 128 : 1024} spellCheck={false} autoComplete="off"
                  className={cn(
                    'h-[42px] w-full rounded-full px-3.5',
                    'border border-[var(--settings-input-border)] bg-[var(--settings-input-bg)]',
                    'text-13 text-[var(--settings-input-text)] placeholder:text-[var(--settings-input-placeholder)]',
                    'outline-none focus:border-[var(--settings-input-border-focus)]',
                    field.secret && 'pr-10',
                  )}
                  style={{ userSelect: 'text', WebkitUserSelect: 'text' }}
                />
                {field.secret && (
                  <button type="button" className="absolute right-3.5 top-1/2 -translate-y-1/2 text-[var(--settings-eye-icon)]"
                    aria-label={common(showSecret ? 'settings.dingtalkBot.hideSecret' : 'settings.dingtalkBot.showSecret')}
                    onClick={() => setVisibleSecrets(previous => ({ ...previous, [field.key]: !showSecret }))}>
                    {showSecret ? <EyeOff size={18} /> : <Eye size={18} />}
                  </button>
                )}
              </div>
            )}
          </FormField>
        );
      })}
      <div className="min-h-[18px] break-words text-12">
        {error ? <span role="alert" className="text-[var(--settings-error-text)]">{error}</span>
          : <span className="text-[var(--settings-source-meta)]">
            {t(platform.type === 'dingtalk' ? 'solo.dingtalkBindHint' : 'solo.connectionHint')}
          </span>}
      </div>
      <Button type="submit" variant="cta" size="lg" disabled={!ready} loading={busy}>{t('connect')}</Button>
      <SetupGuide platform={platform} />
    </form>
  );
}

function PairingMessage({ connection, refresh }: { connection: SoloImConnection; refresh(): Promise<void> }) {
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
    <>
      <p className="text-13 text-muted-foreground">{t('solo.bindHint')}</p>
      <Button variant="secondary" loading={busy} onClick={() => void copy()}>
        {t(copied ? 'solo.copyNewBinding' : 'solo.copyBinding')}
      </Button>
      {copied && <p role="status" className="text-13">{t('solo.bindingCopied')}</p>}
      {error && <p role="alert" className="text-13 text-[var(--error-fg)]">{error}</p>}
    </>
  );
}

function ProjectRow({ name, description, value, save, catalogs }: {
  name: string;
  description: string;
  value: SoloImProjectPreference;
  save(value: SoloImProjectPreference): Promise<void>;
  catalogs: { claude: ReturnType<typeof useAwbRemoteCatalog>; codex: ReturnType<typeof useAwbRemoteCatalog> };
}) {
  const { t } = useTranslation('teamChannels');
  const { confirm } = useConfirmDialog();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const caps = value.engine === 'codex' ? catalogs.codex.capabilities : catalogs.claude.capabilities;
  const vendorKey = value.engine === 'codex' ? 'codex' : 'cc';
  const modelId = value.model ?? caps?.availableModels[0]?.id ?? '';

  async function apply(patch: Partial<SoloImProjectPreference>): Promise<boolean> {
    if (busy) return false;
    setBusy(true);
    setError(false);
    try {
      await save({ ...value, ...patch });
      return true;
    } catch {
      setError(true);
      return false;
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2 py-4">
      <div className="min-w-0 flex-[1_1_230px]">
        <div className="truncate text-13 font-medium" title={name}>{name}</div>
        <p className="line-clamp-2 break-all text-12 text-[var(--settings-section-desc)]" title={description}>{description}</p>
      </div>
      <div className="min-w-0 flex-[2_1_240px]">
        <ModelSelector
          vendorKey={vendorKey}
          modelId={modelId}
          effort={value.effort ?? caps?.availableModels.find(model => model.id === modelId)?.defaultEffort ?? ''}
          triggerVariant="field"
          popoverSide="bottom"
          dense
          agentSwitch={{
            currentVendor: vendorKey,
            hiddenVendors: ['pi', 'orca'],
            onSwitch: (engine, model) => engine === 'pi' ? false
              : apply({ engine, model, effort: null, permission_mode: engine === 'codex' && value.permission_mode === 'acceptEdits'
                ? 'ask' : value.permission_mode }),
          }}
          onProviderChange={(_providerId, model, effort) => model
            ? apply({ model, effort: isImDefaultEffort(effort) ? effort : null })
            : false}
          onModelChange={model => apply({ model, effort: null })}
          onEffortChange={effort => apply({ effort: isImDefaultEffort(effort) ? effort : null })}
          providersOverride={[...catalogs.claude.providers, ...catalogs.codex.providers]}
          capabilitiesOverride={{ 'claude-code': catalogs.claude.capabilities, codex: catalogs.codex.capabilities } as Parameters<typeof ModelSelector>[0]['capabilitiesOverride']}
          ariaContext={`${t('solo.model')} · ${name}`}
          unknownModelLabel={id => id}
          disabled={busy}
          reselectEmitsChange
        />
      </div>
      <div className="basis-[148px]">
        <PermissionSelector
          vendorKey={vendorKey}
          permissionMode={value.permission_mode}
          capabilitiesOverride={caps}
          allowedModes={IM_PERMISSIONS}
          triggerVariant="field"
          dense
          ariaContext={`${t('solo.permission')} · ${name}`}
          disabled={busy || !caps}
          onPermissionModeChange={async (next) => {
            if (next !== 'ask' && next !== 'acceptEdits' && next !== 'auto' && next !== 'bypassPermissions') return;
            if (next === 'bypassPermissions' && !await confirm({
              title: t('solo.fullAccessTitle'), description: t('solo.fullAccessDescription'),
              confirmText: t('solo.fullAccessTitle'), confirmVariant: 'destructive',
            })) return;
            await apply({ permission_mode: next });
          }}
        />
      </div>
      {error && <p role="alert" className="w-full text-13 text-[var(--error-fg)]">{t('solo.saveFailed')}</p>}
    </div>
  );
}

function ProjectSettings({ projects, preferences, save }: {
  projects: ReturnType<typeof useProjectPickerOptions>;
  preferences: SoloImProjectPreference[];
  save(value: SoloImProjectPreference): Promise<void>;
}) {
  const { t } = useTranslation('teamChannels');
  const { t: common } = useTranslation();
  const navigate = useNavigate();
  const claude = useAwbRemoteCatalog(undefined, 'claude-code');
  const codex = useAwbRemoteCatalog(undefined, 'codex');
  const [createProject, setCreateProject] = useState(false);
  const [sshHosts, setSshHosts] = useState<AwbSshBrowseHost[] | null>(null);

  async function openFolder() {
    const result = await importLocalProjectToAwb(common);
    if (!result.ok && result.message) toast.error(result.message);
  }

  async function openRemote() {
    try {
      const response = await window.electronAPI.awb.rpc('ssh_host_list', {});
      const hosts = parseAwbSshBrowseHosts((response as { result?: unknown } | null)?.result ?? response);
      if (hosts.length === 0) {
        toast.warning(common('ccAgent.draft.noSshHostsYet'));
        navigate('/settings?tab=remote-control');
        return;
      }
      setSshHosts(hosts);
    } catch {
      toast.error(common('ccAgent.draft.sshHostListFailed'));
    }
  }

  const rows = [{ path: DIALOGUE, name: t('solo.dialogue'), description: t('solo.dialogueDescription') },
    ...projects.filter(project => project.path !== DIALOGUE).map(project => ({ ...project, description: project.path }))];

  return (
    <div className="flex flex-col gap-3.5">
      <div className={`${PANEL} divide-y divide-[var(--settings-theme-card-border)] px-4`}>
        {rows.map(project => (
          <ProjectRow key={project.path} name={project.name} description={project.description}
            catalogs={{ claude, codex }}
            value={preferences.find(pref => pref.working_dir === project.path) ?? {
              working_dir: project.path, engine: 'claude-code', model: null, effort: null, permission_mode: 'bypassPermissions',
            }} save={save} />
        ))}
      </div>
      <div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="secondary"><Plus size={14} />{t('solo.addProject')}</Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" sideOffset={4} className="min-w-[180px]">
            <DropdownMenuItem onSelect={() => setCreateProject(true)} className="h-8 gap-2">
              <SoloProjectActionLabel action="create" />
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void openFolder()} className="h-8 gap-2">
              <SoloProjectActionLabel action="open" />
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void openRemote()} className="h-8 gap-2">
              <SoloProjectActionLabel action="remote" />
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <AwbCreateProjectDialog open={createProject} onOpenChange={setCreateProject} />
      <AwbSshBrowseDialog
        open={sshHosts !== null}
        host={null}
        hosts={sshHosts ?? []}
        onOpenChange={(open) => { if (!open) setSshHosts(null); }}
        onAdded={refreshKnownAwbProjects}
      />
    </div>
  );
}

export function SoloImSection() {
  const { t } = useTranslation('teamChannels');
  const { confirm } = useConfirmDialog();
  const navigate = useNavigate();
  const projects = useProjectPickerOptions();
  const [page, setPage] = useState<Page>('home');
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

  const types = new Set(settings?.platforms.map(platform => platform.type));
  settings?.connections.forEach(connection => types.add(connection.channel_type));
  const connectionFor = (type: SoloImPlatform) => settings?.connections.find(item => item.channel_type === type);
  const platformFor = (type: SoloImPlatform) => settings?.platforms.find(item => item.type === type);
  async function saveProject(value: SoloImProjectPreference) {
    const saved = await window.electronAPI.soloIm.saveProject(value);
    setSettings(previous => previous && { ...previous,
      projects: [...previous.projects.filter(item => item.working_dir !== saved.working_dir), saved],
    });
  }

  async function selectProject(connection: SoloImConnection, workingDir: string) {
    try {
      await window.electronAPI.soloIm.configure(connection.id, {
        working_dir: workingDir, engine: 'claude-code', model: null,
      });
      await refresh();
    } catch {
      setError(true);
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
    : connection ? t(`platform.${page}`) : t('solo.ownRobot');

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <div className="flex items-center gap-2">
        {page !== 'home' && (
          <Button variant="secondary" tone="quiet" aria-label={t('solo.back')}
            onClick={() => setPage('home')}><ArrowLeft size={16} /></Button>
        )}
        <div>
          <h2 className="text-20 font-medium leading-[1.3] text-[var(--settings-section-title)]">{heading}</h2>
          {page === 'routing' && <p className="text-12 text-[var(--settings-section-desc)]">{t('solo.routingDescription')}</p>}
        </div>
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
              onClick={() => setPage('routing')}>
              {t('solo.routing')}<ChevronRight size={16} className="shrink-0 text-muted-foreground" />
            </button>
          </>
        ) : <p className="text-13 text-muted-foreground">{t('solo.disabled')}</p>
      )}
      {page === 'routing' && settings && <ProjectSettings projects={projects} preferences={settings.projects} save={saveProject} />}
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
            {connection.bound ? <p className="text-13">{t('solo.bound')}</p> : platform && (
              <div className="flex flex-col gap-2">
                <h4 className="text-14 font-medium">{t('solo.waitingForBinding')}</h4>
                {page === 'dingtalk' ? <p className="text-13 text-muted-foreground">{t('solo.dingtalkBindHint')}</p>
                  : <PairingMessage key={connection.id} connection={connection} refresh={refresh} />}
              </div>
            )}
            <FormField label={t('solo.project')}>
              {({ error: _error, ...control }) => (
                <select {...control} className="h-9 w-full min-w-0 rounded-full border bg-transparent px-3 text-13"
                  value={connection.working_dir} onChange={event => void selectProject(connection, event.target.value)}>
                  <option value={DIALOGUE}>{t('solo.dialogue')}</option>
                  {connection.working_dir !== DIALOGUE && !projects.some(item => item.path === connection.working_dir) &&
                    <option value={connection.working_dir} disabled>{connection.working_dir}</option>}
                  {projects.filter(project => project.path !== DIALOGUE).map(project =>
                    <option key={project.path} value={project.path}>{project.name}</option>)}
                </select>
              )}
            </FormField>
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
          <ConnectionForm key={page} platform={platform}
            onConnected={instance => {
              setSettings(previous => previous && { ...previous, connections: [...previous.connections, instance] });
              void refresh();
            }} />
        )
      )}
    </div>
  );
}
