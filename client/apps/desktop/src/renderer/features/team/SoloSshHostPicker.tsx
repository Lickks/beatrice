import { Check, Server } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { SelectField } from '@/components/ui/select';
import { cn } from '@/lib/utils';

export interface SoloSshHost {
  id: string;
  host: string;
  port: number;
  user: string;
}

function SoloSshHostRow({ host, end }: { host: SoloSshHost; end?: ReactNode }) {
  const address = `${host.user}@${host.host}:${host.port}`;
  return (
    <>
      <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-[var(--border-default)] text-[var(--text-secondary)]">
        <Server size={16} aria-hidden />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate text-13 font-semibold" title={host.id}>{host.id}</span>
        <span className="truncate text-12 text-[var(--text-secondary)]" title={address}>{address}</span>
      </span>
      {end && <span className="flex shrink-0 items-center gap-1 text-12 text-[var(--text-secondary)]">{end}</span>}
    </>
  );
}

export function SoloSshHostPicker({ selectedId, onSelect }: {
  selectedId?: string;
  onSelect: (host: SoloSshHost) => void;
}) {
  const { t } = useTranslation();
  const { hosts, failed } = useSoloSshHosts();

  return (
    <div className="overflow-hidden rounded-xl border border-[var(--border-default)]">
      {hosts?.length ? (
        <div role="group" aria-label={t('teamSoloSsh.choose')} className="max-h-56 divide-y divide-[var(--border-default)] overflow-y-auto">
          {hosts.map((host) => {
            const selected = host.id === selectedId;
            return (
              <button
                key={host.id}
                type="button"
                aria-pressed={selected}
                onClick={() => onSelect(host)}
                className={cn(
                  'flex w-full min-w-0 items-center gap-3 px-3 py-2.5 text-left hover:bg-[var(--surface-hover)] focus-visible:outline-offset-[-2px]',
                  selected && 'bg-[var(--surface-hover)]',
                )}
              >
                <SoloSshHostRow host={host} end={selected && <Check size={16} aria-hidden />} />
              </button>
            );
          })}
        </div>
      ) : (
        <p role={failed ? 'alert' : 'status'} className="px-3 py-4 text-13 text-[var(--text-secondary)]">
          {t(failed ? 'teamSoloSsh.loadFailed' : hosts ? 'teamSoloSsh.empty' : 'settings.remoteControl.awbHosts.loading')}
        </p>
      )}
    </div>
  );
}

function useSoloSshHosts() {
  const [hosts, setHosts] = useState<SoloSshHost[]>();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const response = await window.electronAPI.awb.rpc('ssh_host_list', {});
        if (active) setHosts((response as { result: { hosts: SoloSshHost[] } }).result.hosts);
      } catch {
        if (active) setFailed(true);
      }
    };
    void load();
    return () => { active = false; };
  }, []);

  return { hosts, failed };
}

export function SoloSshHostSelect({ host, disabled, onSelect }: {
  host: SoloSshHost | undefined;
  disabled: boolean;
  onSelect: (host: SoloSshHost) => void;
}) {
  const { t } = useTranslation();
  const { hosts, failed } = useSoloSshHosts();
  if (!hosts?.length) {
    return (
      <p role={failed ? 'alert' : 'status'} className="break-words text-12 text-[var(--text-secondary)]">
        {t(failed ? 'teamSoloSsh.loadFailed' : hosts ? 'teamSoloSsh.empty' : 'settings.remoteControl.awbHosts.loading')}
      </p>
    );
  }
  return (
    <SelectField
      value={host?.id ?? ''}
      onValueChange={(id) => {
        const selected = hosts.find((item) => item.id === id);
        if (selected) onSelect(selected);
      }}
      options={hosts.map((item) => ({
        value: item.id,
        label: `${item.id} · ${item.user}@${item.host}:${item.port}`,
      }))}
      ariaLabel={t('teamSoloSsh.choose')}
      className="w-full"
      disabled={disabled}
      placeholder={t('teamSoloSsh.choose')}
    />
  );
}
