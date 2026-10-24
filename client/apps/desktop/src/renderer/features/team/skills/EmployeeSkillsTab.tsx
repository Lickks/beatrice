/**
 * 数字员工详情的 Skills 页签（照 Multica agents/components/tabs/skills-tab + skill-add-dialog）：
 * 已挂的团队空间 skill 与启用开关、卸载；「添加 Skill」从团队空间里挑没挂的。
 * 下面是它工位里自带的 skill（~/.claude/skills、~/.codex/skills、~/.agents/skills），可以对这个数字员工停用。
 * 能不能改看 `canManage`（数字员工所有者、空间 owner/admin，即员工视图的 can_manage）；改动从下一次运行生效。
 *
 *   <EmployeeSkillsTab spaceId={spaceId} employeeId={employee.id} canManage={employee.can_manage} />
 */
import * as Dialog from '@radix-ui/react-dialog';
import { Plus, X } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/lib/toast';

import { teamApi } from '../api';
import { teamPath } from '../nav';
import {
  isSkillOrEmployeeEvent,
  originKey,
  skillErrorText,
  useTeamResource,
  type EmployeeSkill,
  type LocalSkill,
  type TeamSkill,
} from './skills';

export function EmployeeSkillsTab({ spaceId, employeeId, canManage }: {
  spaceId: string;
  employeeId: string;
  canManage: boolean;
}) {
  const { t } = useTranslation('teamSkills');
  const navigate = useNavigate();
  const base = `/team/v1/employees/${encodeURIComponent(employeeId)}/skills`;
  const { data, error, refresh, setData } = useTeamResource<EmployeeSkill[]>(base, [], isSkillOrEmployeeEvent);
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
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <p className="min-w-0 flex-1 text-13 text-muted-foreground">{t('employeeTab.intro')}</p>
        {canManage && (
          <Button size="sm" variant="secondary" onClick={() => setAdding(true)}>
            <Plus size={14} />
            {t('employeeTab.add')}
          </Button>
        )}
      </div>
      {error ? <p className="text-13 text-[var(--error-fg)]" role="alert">{skillErrorText(t, error)}</p> : null}
      {!error && skills.length === 0 && (
        <p className="rounded-lg border border-dashed border-[var(--border-default)] p-6 text-center text-13 text-muted-foreground">
          {t('employeeTab.empty')}
        </p>
      )}
      <ul className="flex flex-col divide-y divide-[var(--border-default)]">
        {skills.map((s) => (
          <li key={s.id} className="flex items-center gap-3 py-2">
            <button type="button" className="min-w-0 flex-1 text-left"
              onClick={() => navigate(teamPath(spaceId, `skills/${encodeURIComponent(s.id)}`))}>
              <div className="truncate text-13 font-medium">{s.name}</div>
              <div className="truncate text-12 text-muted-foreground">{s.description || t(originKey(s.origin))}</div>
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
      {skills.length > 0 && <p className="text-12 text-muted-foreground">{t('detail.nextRun')}</p>}
      <LocalSkills employeeId={employeeId} canManage={canManage} />
      {adding && (
        <AddSkillsDialog spaceId={spaceId} attached={new Set(skills.map((s) => s.id))} onClose={() => setAdding(false)}
          onAdd={(ids) => call(() => teamApi.post<EmployeeSkill[]>(`${base}/add`, { skill_ids: ids }))} />
      )}
    </div>
  );
}

/** Multica agent skills-tab 的 runtime local skills：停用名单存在数字员工上，从下一次运行生效。 */
function LocalSkills({ employeeId, canManage }: { employeeId: string; canManage: boolean }) {
  const { t } = useTranslation('teamSkills');
  const id = encodeURIComponent(employeeId);
  const { data, error, loading, refresh, setData } = useTeamResource<LocalSkill[]>(
    `/team/v1/employees/${id}/local-skills`, [], () => false);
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
    <section className="mt-3 flex flex-col gap-2" aria-label={t('employeeTab.localTitle')}>
      <h3 className="text-13 font-medium">{t('employeeTab.localTitle')}</h3>
      <p className="text-12 text-muted-foreground">{t('employeeTab.localIntro')}</p>
      {error ? (
        <p className="text-12 text-[var(--error-fg)]" role="alert">{skillErrorText(t, error)}</p>
      ) : !loading && rows.length === 0 ? (
        <p className="text-12 text-muted-foreground">{t('employeeTab.localEmpty')}</p>
      ) : (
        <ul className="flex flex-col divide-y divide-[var(--border-default)]">
          {rows.map((s) => (
            <li key={s.path} className="flex items-center gap-3 py-2">
              <div className="min-w-0 flex-1">
                <div className="truncate text-13 font-medium">{s.name}</div>
                <div className="truncate font-mono text-11 text-muted-foreground">{s.path}</div>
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
  const { data } = useTeamResource<TeamSkill[]>(`/team/v1/spaces/${encodeURIComponent(spaceId)}/skills`, [],
    (type) => type.startsWith('skill:'));
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const options = (Array.isArray(data) ? data : []).filter((s) => !attached.has(s.id));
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
            <ul className="mt-4 max-h-72 overflow-auto rounded-lg border border-[var(--border-default)]">
              {options.map((s) => (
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
            </ul>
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
