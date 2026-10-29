/**
 * 运行详情里的「用了哪些 Skill 的第几版」（第 29 项）：运行领取时记下的 {skill_id: version}，名字从团队空间的 Skill 列表取，
 * 已删除的 Skill 写「已删除的 Skill」。要看那一版的内容去 Skill 详情页的「历史版本」。
 */
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { teamQueryClient } from '../query/client';
import { skillListOptions } from '../query/pageQueries';

export function RunSkillVersions({ spaceId, versions }: { spaceId: string; versions?: Record<string, number> | null }) {
  const { t } = useTranslation('teamSkills');
  const entries = Object.entries(versions ?? {});
  const has = entries.length > 0;
  const list = useQuery({ ...skillListOptions(spaceId), enabled: has && !!spaceId }, teamQueryClient).data;
  const names = useMemo(() => Object.fromEntries((list ?? []).map((s) => [s.id, s.name])) as Record<string, string>, [list]);

  if (!has) return null;
  return (
    <p className="flex flex-wrap items-center gap-x-1 text-xs text-[var(--text-secondary)]" data-testid="run-skill-versions">
      <span>{t('runSkills.label')}</span>
      {entries.map(([id, version], i) => (
        <span key={id}>
          {t('runSkills.item', { name: names[id] ?? t('runSkills.deleted'), version })}
          {i < entries.length - 1 && t('runSkills.separator')}
        </span>
      ))}
    </p>
  );
}
