import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';

import { PAGE_RULES } from '../pageRealtime';
import { employeeKeys, savedViewKeys, usageKeys, wakeupKeys } from '../pageQueries';

const qc = new QueryClient();
const rule = (type: string) => PAGE_RULES.filter((r) => type.startsWith(r.prefix));
const keysOf = (type: string, payload?: unknown) =>
  rule(type).flatMap((r) => r.keys('S', { type, space_id: 'S', payload } as never, qc));

describe('页面规则：用量 / 额度', () => {
  it('运行结束：用量页整体失效，带员工 id 时再刷这名员工的用量卡和额度，且走 1s 合并', () => {
    for (const type of ['run:completed', 'run:failed', 'run:cancelled']) {
      expect(rule(type).some((r) => r.state)).toBe(true);
      expect(keysOf(type, { employee_id: 'e1' })).toEqual(
        expect.arrayContaining([usageKeys.pageAll('S'), usageKeys.employeeAll('S', 'e1'), usageKeys.quota('S', 'e1')]),
      );
    }
  });

  it('运行结束没带员工 id：只失效用量页', () => {
    expect(keysOf('run:completed')).toEqual(expect.arrayContaining([usageKeys.pageAll('S')]));
    expect(keysOf('run:completed')).not.toContainEqual(usageKeys.quota('S', 'e1'));
  });
});

describe('页面规则：员工详情 / 修改记录 / 列表统计', () => {
  it('修改记录只刷出事的那名员工', () => {
    expect(keysOf('employee_revision:created', { revision: { employee_id: 'e1' } })).toEqual([employeeKeys.revisions('S', 'e1')]);
    expect(keysOf('employee_revision:created', {})).toEqual([]);
  });

  it('运行入队 / 结束刷列表统计，且走 1s 合并', () => {
    for (const type of ['run:queued', 'run:completed', 'run:failed', 'run:cancelled']) {
      expect(rule(type).some((r) => r.state)).toBe(true);
      expect(keysOf(type)).toContainEqual(employeeKeys.statsAll('S'));
    }
    expect(keysOf('run:started')).not.toContainEqual(employeeKeys.statsAll('S'));
  });

  it('Skill / 成员变了员工详情跟着刷', () => {
    expect(keysOf('skill:updated')).toContainEqual(employeeKeys.detailAll('S'));
    expect(keysOf('member:added')).toContainEqual(employeeKeys.detailAll('S'));
  });
});

describe('页面规则：项目详情', () => {
  it('项目资源变了刷 projects 前缀（详情、资源、失败任务）', () => {
    expect(keysOf('project_resource:updated', { project_id: 'p1' })).toEqual([['projects', 'S']]);
  });
});

describe('页面规则：唤醒', () => {
  it('wakeup 事件刷整个唤醒前缀（清单、卡片小标、任务上的规则）', () => {
    expect(keysOf('wakeup:updated')).toEqual([wakeupKeys.all('S')]);
  });

  it('运行属于哪条任务就刷那条任务的规则，且走 1s 合并；没带任务 id 不刷', () => {
    expect(rule('run:completed').some((r) => r.state)).toBe(true);
    expect(keysOf('run:started', { issue_id: 'i1' })).toEqual(expect.arrayContaining([wakeupKeys.issue('S', 'i1'), wakeupKeys.childDone('S', 'i1')]));
    expect(keysOf('run:started', {})).not.toContainEqual(wakeupKeys.issue('S', 'i1'));
  });

  it('任务变了刷它自己和新旧父任务上的规则', () => {
    const keys = keysOf('issue:updated', { issue: { id: 'c1', parent_id: 'p2' }, prev: { parent_id: 'p1' } });
    for (const id of ['c1', 'p1', 'p2']) {
      expect(keys).toContainEqual(wakeupKeys.issue('S', id));
      expect(keys).toContainEqual(wakeupKeys.childDone('S', id));
    }
  });
});

describe('页面规则：保存的视图', () => {
  it('issue_view 事件刷视图列表', () => {
    expect(keysOf('issue_view:updated')).toContainEqual(savedViewKeys.all('S'));
  });
});
