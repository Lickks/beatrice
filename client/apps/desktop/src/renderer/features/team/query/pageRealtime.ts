/**
 * 各功能页的实时事件 → 缓存失效规则（并进 `realtime.ts` 的 `ALL_RULES`）。
 * 页面里不再自己订阅事件：事件来了只失效 key，在看的 query 自己重取，没人看的等下次挂载。
 * 员工 / 运行类事件沿用外壳的 1s 合并（`state: true`），其余 100ms 防抖。
 */
import type { QueryKey } from '@tanstack/react-query';

import type { Rule } from './realtime';
import { skillKeys, templateKeys } from './pageQueries';

const inSpace = (spaceId: string | null, ...keys: Array<(s: string) => QueryKey>): QueryKey[] =>
  spaceId ? keys.map((k) => k(spaceId)) : [];

export const PAGE_RULES: Rule[] = [
  { prefix: 'skill:', keys: (s) => inSpace(s, skillKeys.all) },
  // 员工挂载 / 归档会改 Skill 的「使用者」数；只带列表、详情、员工名下的，不碰版本历史
  {
    prefix: 'employee:',
    state: true,
    keys: (s) => inSpace(s, skillKeys.list, skillKeys.detailAll, skillKeys.employeeAll),
  },
  { prefix: 'template:', keys: () => [templateKeys.all()] },
];
