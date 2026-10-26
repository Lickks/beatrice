/**
 * 运行详情里的「用了哪些 Skill 的第几版」（第 29 项）：运行领取时记下的 {skill_id: version}，名字从团队空间的 Skill 列表取，
 * 已删除的 Skill 写「已删除的 Skill」。要看那一版的内容去 Skill 详情页的「历史版本」。
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { teamApi } from '../api';
import type { TeamSkill } from './skills';

export function RunSkillVersions({ spaceId, versions }: { spaceId: string; versions?: Record<string, number> | null }) {
  const { t } = useTranslation('teamSkills');
  const entries = Object.entries(versions ?? {});
  const [names, setNames] = useState<Record<string, string>>({});
  const has = entries.length > 0;

  useEffect(() => {
    if (!has) return;
    let live = true;
    teamApi.get<TeamSkill[]>(`/team/v1/spaces/${encodeURIComponent(spaceId)}/skills`)
      .then((list) => live && setNames(Object.fromEntries((Array.isArray(list) ? list : []).map((s) => [s.id, s.name]))))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [spaceId, has]);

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
