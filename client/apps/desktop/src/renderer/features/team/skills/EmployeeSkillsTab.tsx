/**
 * 数字员工详情「Skills 与 MCP」页签的 Skills 部分（照 Multica agents/components/tabs/skills-tab + skill-add-dialog）：
 * 已挂的团队空间 skill 与启用开关、卸载；「添加 Skill」从团队空间里挑没挂的。
 * 下面是它工位里自带的 skill（~/.claude/skills、~/.codex/skills、~/.agents/skills），可以对这个数字员工停用。
 * 能不能改看 `canManage`（数字员工所有者、空间 owner/admin，即员工视图的 can_manage）；改动从下一次运行生效。
 * 两块各是一张 Solo 设置页那种卡片：标题行右边放「添加」，列表在卡片里。
 *
 *   <EmployeeSkillsTab spaceId={spaceId} employeeId={employee.id} canManage={employee.can_manage} />
 */
import * as Dialog from '@radix-ui/react-dialog';
import { Plus, X } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { SETTINGS_CARD_CLASS } from '@/components/settings/settingsRowClasses';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/lib/toast';

import { teamApi } from '../api';
import { teamPath } from '../nav';
import { teamQueryClient } from '../query/client';
import { employeeSkillsOptions, localSkillsOptions, skillListOptions } from '../query/pageQueries';
import { useTeamQuery } from '../query/useTeamQuery';
import {
  filterSkills,
  originKey,
  skillErrorText,
  type EmployeeSkill,
  type LocalSkill,
} from './skills';

export function EmployeeSkillsTab({ spaceId, employeeId, canManage }: {
  spaceId: string;
  employeeId: string;
  canManage: boolean;
}) {
  const { t } = useTranslation('teamSkills');
  const navigate = useNavigate();
  const base = `/team/v1/employees/${encodeURIComponent(employeeId)}/skills`;
  const { data, loadError: error, refresh, setData } = useTeamQuery<EmployeeSkill[]>(employeeSkillsOptions(spaceId, employeeId), []);
  const [adding, setAdding] = useState(false);
  const skills = Array.isArray(data) ? data : [];

  const call = async (fn: () => Promise<EmployeeSkill[]>) => {
    try {
      setData(await fn());
    } catch (e) {
      toast.error(skillErrorText(t, e));
      refresh();
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <section className={SETTINGS_CARD_CLASS} aria-label={t('employeeTab.title')}>
        <CardHead title={t('employeeTab.title')} hint={t('employeeTab.intro')}>
          {canManage && (
            <Button size="sm" variant="secondary" compact onClick={() => setAdding(true)}>
              <Plus size={14} />
              {t('employeeTab.add')}
            </Button>
          )}
        </CardHead>
        {error ? <p className="px-4 pb-3.5 text-13 text-[var(--error-fg)]" role="alert">{skillErrorText(t, error)}</p> : null}
        {!error && skills.length === 0 && <p className="px-4 pb-3.5 text-13 text-[var(--text-secondary)]">{t('employeeTab.empty')}</p>}
        {skills.length > 0 && (
          <ul className={LIST_CLASS}>
            {skills.map((s) => (
              <li key={s.id} className="flex items-center gap-3 px-4 py-2.5">
                <button type="button" className="min-w-0 flex-1 text-left"
                  onClick={() => navigate(teamPath(spaceId, `skills/${encodeURIComponent(s.id)}`))}>
                  <div className="truncate text-13 font-medium text-[var(--text-primary)] hover:underline">{s.name}</div>
                  <div className="truncate text-12 text-[var(--text-secondary)]">{s.description || t(originKey(s.origin))}</div>
                </button>
                <Switch checked={s.enabled} disabled={!canManage} aria-label={t('employeeTab.enabled', { name: s.name })}
                  onCheckedChange={(enabled) => void call(() =>
                    teamApi.put<EmployeeSkill[]>(`${base}/${encodeURIComponent(s.id)}/enabled`, { enabled }))} />
                {canManage && (
                  <Button size="xxs" variant="secondary" tone="quiet" compact aria-label={t('employeeTab.remove', { name: s.name })}
                    onClick={() => void call(() => teamApi.del<EmployeeSkill[]>(`${base}/${encodeURIComponent(s.id)}`))}>
                    <X size={13} />
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
        {skills.length > 0 && (
          <p className="border-t border-[var(--settings-theme-card-border)] px-4 py-2 text-12 text-[var(--text-secondary)]">{t('detail.nextRun')}</p>
        )}
      </section>
      <LocalSkills spaceId={spaceId} employeeId={employeeId} canManage={canManage} />
      {adding && (
        <AddSkillsDialog spaceId={spaceId} attached={new Set(skills.map((s) => s.id))} onClose={() => setAdding(false)}
          onAdd={(ids) => call(() => teamApi.post<EmployeeSkill[]>(`${base}/add`, { skill_ids: ids }))} />
      )}
    </div>
  );
}

const LIST_CLASS = 'divide-y divide-[var(--settings-theme-card-border)] border-t border-[var(--settings-theme-card-border)]';

export function CardHead({ title, hint, children }: { title: string; hint: string; children?: ReactNode }) {
  return (
    <div className="flex items-start gap-3 px-4 pb-3 pt-3.5">
      <div className="min-w-0 flex-1">
        <h2 className="text-14 font-medium text-[var(--settings-section-title)]">{title}</h2>
        <p className="text-12 leading-[1.4] text-[var(--text-secondary)]">{hint}</p>
      </div>
      {children}
    </div>
  );
}

/** Multica agent skills-tab 的 runtime local skills：停用名单存在数字员工上，从下一次运行生效。 */
function LocalSkills({ spaceId, employeeId, canManage }: { spaceId: string; employeeId: string; canManage: boolean }) {
  const { t } = useTranslation('teamSkills');
  const id = encodeURIComponent(employeeId);
  const { data, loadError: error, loading, refresh, setData } = useTeamQuery<LocalSkill[]>(localSkillsOptions(spaceId, employeeId), []);
  const rows = Array.isArray(data) ? data : [];
  const setEnabled = async (skill: LocalSkill, enabled: boolean) => {
    setData(rows.map((r) => (r.name === skill.name ? { ...r, disabled: !enabled } : r)));
    try {
      await teamApi.put(`/team/v1/employees/${id}/runtime-skills/enabled`, { name: skill.name, enabled });
    } catch (e) {
      toast.error(skillErrorText(t, e));
      refresh();
    }
  };
  return (
    <section className={SETTINGS_CARD_CLASS} aria-label={t('employeeTab.localTitle')}>
      <CardHead title={t('employeeTab.localTitle')} hint={t('employeeTab.localIntro')} />
      {error ? (
        <p className="px-4 pb-3.5 text-12 text-[var(--error-fg)]" role="alert">{skillErrorText(t, error)}</p>
      ) : !loading && rows.length === 0 ? (
        <p className="px-4 pb-3.5 text-13 text-[var(--text-secondary)]">{t('employeeTab.localEmpty')}</p>
      ) : (
        <ul className={LIST_CLASS}>
          {rows.map((s) => (
            <li key={s.path} className="flex items-center gap-3 px-4 py-2.5">
              <div className="min-w-0 flex-1">
                <div className="truncate text-13 font-medium">{s.name}</div>
                <div className="truncate font-mono text-11 text-[var(--text-secondary)]">{s.path}</div>
              </div>
              <Switch checked={!s.disabled} disabled={!canManage} aria-label={t('employeeTab.localEnabled', { name: s.name })}
                onCheckedChange={(enabled) => void setEnabled(s, enabled)} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function AddSkillsDialog({ spaceId, attached, onClose, onAdd }: {
  spaceId: string;
  attached: Set<string>;
  onClose: () => void;
  onAdd: (ids: string[]) => Promise<void>;
}) {
  const { t } = useTranslation('teamSkills');
  const { data } = useQuery(skillListOptions(spaceId), teamQueryClient);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState('');
  const options = (Array.isArray(data) ? data : []).filter((s) => !attached.has(s.id));
  const shown = filterSkills(options, query);
  const toggle = (id: string) => setPicked((prev) => {
    const next = new Set(prev);
    if (!next.delete(id)) next.add(id);
    return next;
  });

  return (
    <Dialog.Root open onOpenChange={(open) => !open && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-0 z-[10000] m-auto h-fit w-[440px] max-w-[calc(100vw-32px)] p-5"
          style={WINDOW_NO_DRAG_STYLE}
          aria-describedby={undefined}
        >
          <Dialog.Title className="text-lg font-medium">{t('employeeTab.addTitle')}</Dialog.Title>
          {options.length === 0 ? (
            <p className="mt-4 text-13 text-muted-foreground">{t('employeeTab.noneLeft')}</p>
          ) : (
            <>
            <Input size="sm" className="mt-4" value={query} onChange={setQuery}
              placeholder={t('employeeTab.search')} aria-label={t('employeeTab.search')} />
            <ul className="mt-2 max-h-72 overflow-auto rounded-lg border border-[var(--border-default)]">
              {shown.map((s) => (
                <li key={s.id}>
                  <label className="flex cursor-pointer items-start gap-2 px-3 py-2 hover:bg-[var(--surface-hover)]">
                    <input type="checkbox" className="mt-1" checked={picked.has(s.id)} onChange={() => toggle(s.id)} />
                    <span className="min-w-0">
                      <span className="block text-13 font-medium">{s.name}</span>
                      {s.description && <span className="block truncate text-12 text-muted-foreground">{s.description}</span>}
                    </span>
                  </label>
                </li>
              ))}
              {shown.length === 0 && <li className="px-3 py-4 text-center text-13 text-muted-foreground">{t('employeeTab.noMatch')}</li>}
            </ul>
            </>
          )}
          <div className="mt-4 flex justify-end gap-2">
            <Button variant="secondary" onClick={onClose}>{t('common.cancel')}</Button>
            <Button variant="primary" disabled={picked.size === 0} loading={busy} onClick={() => void (async () => {
              setBusy(true);
              await onAdd([...picked]);
              onClose();
            })()}>
              {t('employeeTab.addSubmit', { count: picked.size })}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
