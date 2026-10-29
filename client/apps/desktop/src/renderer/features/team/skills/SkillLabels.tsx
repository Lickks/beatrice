/**
 * Skill 详情侧栏的标签（照 Multica skill 的 resource labels）：已挂的标签 + 选择 / 新建 skill 标签。
 * 标签是 `resource_type=skill` 的，和任务标签分开；能不能改看 `canManage`（skill 创建者、空间 owner/admin）。
 */
import { useQuery } from '@tanstack/react-query';
import { Plus, Tag, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { toast } from '@/lib/toast';

import { teamApi } from '../api';
import { LABEL_COLORS, LabelDot, OptionsPicker } from '../issues/pickers';
import { teamQueryClient } from '../query/client';
import { typedLabelListOptions } from '../query/pageQueries';
import { skillErrorText, type SkillLabel } from './skills';

export function SkillLabels({ spaceId, skillId, labels, canManage, onChanged }: {
  spaceId: string;
  skillId: string;
  labels: SkillLabel[];
  canManage: boolean;
  onChanged: () => void;
}) {
  const { t } = useTranslation('teamSkills');
  const all = useQuery(typedLabelListOptions(spaceId, 'skill'), teamQueryClient);
  const options = all.data ?? [];
  const base = `/team/v1/skills/${encodeURIComponent(skillId)}/labels`;
  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      onChanged();
    } catch (e) {
      toast.error(skillErrorText(t, e));
    }
  };
  const attached = new Set(labels.map((l) => l.id));
  const toggle = (id: string) =>
    void run(() => (attached.has(id) ? teamApi.del(`${base}/${encodeURIComponent(id)}`) : teamApi.post(base, { label_id: id })));

  return (
    <section className="flex flex-col gap-2" aria-label={t('labels.title')}>
      <div className="flex items-center justify-between">
        <span className="text-13 font-medium">{t('labels.title')}</span>
        {canManage && (
          <OptionsPicker
            multiple
            align="end"
            ariaLabel={t('labels.add')}
            options={options.map((l) => ({ value: l.id, label: l.name, icon: <LabelDot color={l.color} /> }))}
            selected={[...attached]}
            onSelect={toggle}
            footer={(query) => {
              const name = query.trim();
              if (!name || options.some((l) => l.name.toLowerCase() === name.toLowerCase())) return null;
              return (
                <button
                  type="button"
                  className="mt-1 flex w-full items-center gap-2 rounded-md border-t border-[var(--border-default)] px-2 py-1.5 text-left text-sm hover:bg-[var(--surface-hover)]"
                  onClick={() => void run(async () => {
                    const label = await teamApi.post<SkillLabel>(`/team/v1/spaces/${encodeURIComponent(spaceId)}/labels`, {
                      name, color: LABEL_COLORS[options.length % LABEL_COLORS.length], resource_type: 'skill',
                    });
                    await teamQueryClient.invalidateQueries({ queryKey: typedLabelListOptions(spaceId, 'skill').queryKey });
                    await teamApi.post(base, { label_id: label.id });
                  })}
                >
                  <Plus className="h-3.5 w-3.5" />
                  {t('labels.create', { name })}
                </button>
              );
            }}
            trigger={
              <button type="button" aria-label={t('labels.add')}
                className="rounded-md p-1 text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)]">
                <Tag className="h-3.5 w-3.5" />
              </button>
            }
          />
        )}
      </div>
      {labels.length === 0 ? (
        <p className="text-12 text-muted-foreground">{t('labels.none')}</p>
      ) : (
        <ul className="flex flex-wrap gap-1">
          {labels.map((l) => (
            <li key={l.id} className="inline-flex items-center gap-1 rounded-full border border-[var(--border-default)] px-1.5 text-xs">
              <LabelDot color={l.color} />
              {l.name}
              {canManage && (
                <button type="button" aria-label={t('labels.remove', { name: l.name })} onClick={() => toggle(l.id)}
                  className="text-[var(--text-tertiary)] hover:text-[var(--text-primary)]">
                  <X className="h-3 w-3" />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
