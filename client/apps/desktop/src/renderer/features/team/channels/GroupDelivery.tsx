import { useQuery } from '@tanstack/react-query';
import { Building2, MessageCircle, Plus, X } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';

import { teamApi } from '../api';
import { teamQueryClient } from '../query/client';
import { channelConfigOptions, channelKeys } from '../query/pageQueries';
import { STATE } from '../stateColors';

export interface GroupDestinationRef {
  installation_id: string;
  group_id: string;
}

export interface GroupDestination extends GroupDestinationRef {
  platform: 'weaver' | 'dingtalk';
  name: string;
  bot_name: string;
}

export interface GroupDeliveryResult extends GroupDestination {
  state: 'sent' | 'failed' | 'unconfirmed' | 'sending';
  reason?: 'destination_unavailable' | 'bridge_offline' | 'platform_rejected' | 'receipt_unconfirmed' | 'partial_delivery';
  sent_at?: string;
}

const MAX_GROUPS = 20;
const PLATFORMS = ['weaver', 'dingtalk'] as const;
const keyOf = ({ installation_id, group_id }: GroupDestinationRef) => JSON.stringify([installation_id, group_id]);

export function groupDestinationRefs(groups: GroupDestination[]): GroupDestinationRef[] {
  return groups.map(({ installation_id, group_id }) => ({ installation_id, group_id }));
}

function PlatformIcon({ platform }: { platform: GroupDestination['platform'] }) {
  const Icon = platform === 'weaver' ? Building2 : MessageCircle;
  return <Icon size={14} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" />;
}

export function GroupNames({ groups, onRemove, disabled }: {
  groups: GroupDestination[];
  onRemove?: (group: GroupDestination) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation('teamChannels');
  return groups.map((group) => (
    <span key={keyOf(group)} title={[group.name, group.bot_name, group.group_id].filter(Boolean).join(' · ')} className="inline-flex max-w-full min-w-0 items-center gap-1.5 text-13">
      <PlatformIcon platform={group.platform} />
      <span className="min-w-0 truncate">{group.name}</span>
      <span className="shrink-0 text-11 text-[var(--text-tertiary)]">{t(`groupDelivery.platform.${group.platform}`)}</span>
      {onRemove && (
        <button type="button" disabled={disabled} onClick={() => onRemove(group)}
          aria-label={t('groupDelivery.remove', { name: group.name })}
          className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:opacity-50">
          <X size={12} aria-hidden />
        </button>
      )}
    </span>
  ));
}

export function GroupDestinationPicker({ spaceId, employeeId, value, onChange, disabled, className }: {
  spaceId: string;
  employeeId: string | null | undefined;
  value: GroupDestination[];
  onChange: (value: GroupDestination[]) => void;
  disabled?: boolean;
  className?: string;
}) {
  const { t } = useTranslation('teamChannels');
  const config = useQuery({ ...channelConfigOptions(), enabled: !!employeeId }, teamQueryClient);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<GroupDestination[]>([]);
  const [search, setSearch] = useState('');
  const query = useQuery({
    queryKey: [...channelKeys.all(spaceId), 'group-destinations', employeeId] as const,
    enabled: open && !!employeeId,
    queryFn: () => teamApi.get<GroupDestination[]>(
      `/team/v1/spaces/${encodeURIComponent(spaceId)}/employees/${encodeURIComponent(employeeId ?? '')}/group-destinations`,
    ),
  }, teamQueryClient);
  const canChoose = Boolean(employeeId && config.data?.enabled);
  if (!canChoose && !value.length) return null;

  const needle = search.trim().toLocaleLowerCase();
  const groups = (query.data ?? []).filter((group) =>
    [group.name, group.bot_name, group.group_id].some((part) => part.toLocaleLowerCase().includes(needle)),
  );
  const picked = new Set(draft.map(keyOf));
  const changeOpen = (next: boolean) => {
    if (next) {
      setDraft(value);
      setSearch('');
    }
    setOpen(next);
  };

  return (
    <div className={cn('min-w-0 space-y-1.5', className)}>
      <div className="text-12 font-medium text-[var(--text-secondary)]">{t('groupDelivery.label')}</div>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        <GroupNames groups={value} disabled={disabled} onRemove={(group) => onChange(value.filter((item) => keyOf(item) !== keyOf(group)))} />
        {canChoose && (
          <Popover open={open} onOpenChange={changeOpen}>
            <PopoverTrigger asChild>
              <button type="button" disabled={disabled} className="inline-flex min-h-7 shrink-0 items-center gap-1.5 rounded-md px-1.5 text-12 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] disabled:opacity-50">
                <Plus size={13} aria-hidden />
                {t('groupDelivery.add')}
              </button>
            </PopoverTrigger>
            <PopoverContent align="start" aria-label={t('groupDelivery.label')}
              className="z-[10002] flex max-h-[var(--radix-popover-content-available-height)] w-[340px] max-w-[calc(100vw-32px)] flex-col gap-2 p-2.5"
              onKeyDown={(event) => { if (event.key === 'Enter') event.stopPropagation(); }}>
              <Input aria-label={t('groupDelivery.search')} placeholder={t('groupDelivery.search')} maxLength={256} value={search} onChange={setSearch} />
              <div className="min-h-0 overflow-y-auto">
                {query.isError ? (
                  <button type="button" className="px-2 py-2 text-12 underline" onClick={() => void query.refetch()}>
                    {t('groupDelivery.retry')}
                  </button>
                ) : query.isPending ? (
                  <p role="status" className="px-2 py-2 text-12 text-[var(--text-secondary)]">{t('groupDelivery.loading')}</p>
                ) : !groups.length ? (
                  <p className="px-2 py-2 text-12 text-[var(--text-secondary)]">
                    {t(needle ? 'groupDelivery.noMatches' : 'groupDelivery.empty')}
                  </p>
                ) : PLATFORMS.map((platform) => {
                  const rows = groups.filter((group) => group.platform === platform);
                  if (!rows.length) return null;
                  const nameCount = new Map<string, number>();
                  for (const group of rows) nameCount.set(group.name, (nameCount.get(group.name) ?? 0) + 1);
                  return (
                    <fieldset key={platform} className="min-w-0 py-1">
                      <legend className="px-2 text-12 text-[var(--text-secondary)]">{t(`groupDelivery.platform.${platform}`)}</legend>
                      {rows.map((group) => {
                        const checked = picked.has(keyOf(group));
                        const sameName = (nameCount.get(group.name) ?? 0) > 1;
                        return (
                          <label key={keyOf(group)} title={[group.name, group.bot_name, group.group_id].filter(Boolean).join(' · ')}
                            className="flex min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-13 hover:bg-[var(--surface-hover)]">
                            <input type="checkbox" checked={checked} disabled={!checked && draft.length >= MAX_GROUPS}
                              className="shrink-0 accent-[var(--text-primary)]"
                              onChange={() => setDraft((previous) => checked
                                ? previous.filter((item) => keyOf(item) !== keyOf(group))
                                : [...previous, group])} />
                            <span className="min-w-0 truncate">{group.name}</span>
                            {sameName && <span className="max-w-[40%] truncate text-11 text-[var(--text-tertiary)]">
                              {group.bot_name ? `${group.bot_name} · ${group.group_id}` : group.group_id}
                            </span>}
                          </label>
                        );
                      })}
                    </fieldset>
                  );
                })}
              </div>
              <div className="flex shrink-0 items-center justify-between gap-2 border-t border-[var(--border-default)] px-1 pt-2">
                <span className="text-12 text-[var(--text-secondary)]">
                  {draft.length >= MAX_GROUPS ? t('groupDelivery.limit', { count: MAX_GROUPS }) : t('groupDelivery.selectedCount', { count: draft.length })}
                </span>
                <Button type="button" size="xs" variant="cta" onClick={() => { onChange(draft); setOpen(false); }}>
                  {t('groupDelivery.done')}
                </Button>
              </div>
            </PopoverContent>
          </Popover>
        )}
      </div>
    </div>
  );
}

export function GroupDeliverySummary({ groups }: { groups?: GroupDeliveryResult[] }) {
  const { t } = useTranslation('teamChannels');
  if (!groups?.length) return null;
  return (
    <section className="min-w-0 rounded-lg border border-[var(--border-default)] px-3 py-2 text-12">
      <h3 className="pb-1 font-medium">{t('groupDelivery.history')}</h3>
      <ul className="divide-y divide-[var(--border-default)]">
        {groups.map((group) => (
          <li key={keyOf(group)} className="min-w-0 py-1.5">
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3">
              <GroupNames groups={[group]} />
              <span className={group.state === 'sent' ? STATE.green.text : group.state === 'failed' ? STATE.red.text
                : group.state === 'unconfirmed' ? STATE.orange.text : 'text-[var(--text-secondary)]'}>
                {t(`groupDelivery.state.${group.state}`)}
              </span>
            </div>
            {group.reason && <p className="mt-0.5 break-words text-[var(--text-secondary)]">{t(`groupDelivery.reason.${group.reason}`)}</p>}
          </li>
        ))}
      </ul>
    </section>
  );
}
