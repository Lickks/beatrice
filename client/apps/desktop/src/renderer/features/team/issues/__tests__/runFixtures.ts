import type { TeamRun } from '../types';

/** 执行日志 / 头部 chip / 评论里的运行块这几组用例共用的运行桩 */
export function makeRun(over: Partial<TeamRun> = {}): TeamRun {
  return {
    id: 'r',
    space_id: 's1',
    employee_id: 'e1',
    employee_name: 'Eve',
    kind: 'issue',
    issue_id: 'i1',
    status: 'running',
    trigger_source: 'mention',
    trigger_comment_id: null,
    trigger_summary: null,
    attempt: 1,
    failure_reason: null,
    error: null,
    cancelled_by_type: null,
    cancelled_by_id: null,
    cancelled_by_name: '',
    created_at: '2026-10-24T10:00:00Z',
    started_at: null,
    completed_at: null,
    ...over,
  };
}
