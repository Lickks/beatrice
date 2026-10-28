/** 对话页和任务页「问员工」分栏共用的数据：我的对话、数字员工、项目、在跑的对话，跟着实时事件刷新。 */
import { useCallback, useEffect, useState } from 'react';

import { teamApi } from '../api';
import { employeeApi, type TeamEmployee } from '../employees/types';
import { useTeamEvents } from '../events';
import { chatApi, type ChatProject, type TeamChat } from './model';

/** 能发起对话的数字员工 */
export const usableEmployees = (employees: TeamEmployee[]) => employees.filter((e) => !e.archived_at && e.can_invoke);

const LAST_EMPLOYEE_KEY = (spaceId: string) => `team-chat-last-employee:${spaceId}`;

/** 上次发消息用的数字员工（任务负责人不是数字员工时默认选它） */
export function lastEmployee(spaceId: string): string | null {
  try {
    return localStorage.getItem(LAST_EMPLOYEE_KEY(spaceId));
  } catch {
    return null;
  }
}

export function rememberEmployee(spaceId: string, employeeId: string) {
  try {
    localStorage.setItem(LAST_EMPLOYEE_KEY(spaceId), employeeId);
  } catch {
    /* 存不了就下次再选 */
  }
}

/** 每个对话取头部那一轮：已经领出去的在前，其余按创建先后（接口已按创建先后给）。排在后面的消息不是头部。 */
export function headRuns(list: { run_id: string; status: string; chat_id: string }[]): Map<string, string> {
  const out = new Map<string, { runId: string; active: boolean }>();
  for (const r of list) {
    const active = r.status !== 'queued' && r.status !== 'deferred';
    const cur = out.get(r.chat_id);
    if (!cur || (active && !cur.active)) out.set(r.chat_id, { runId: r.run_id, active });
  }
  return new Map([...out].map(([chatId, v]) => [chatId, v.runId]));
}

export function useChatData(spaceId: string) {
  const [chats, setChats] = useState<TeamChat[]>([]);
  const [employees, setEmployees] = useState<TeamEmployee[]>([]);
  const [employeesLoaded, setEmployeesLoaded] = useState(false);
  /** 有一轮没结束的对话 → 它头部那一轮的运行 id（行上的「停止」停它） */
  const [running, setRunning] = useState<ReadonlyMap<string, string>>(new Map());
  const [projects, setProjects] = useState<ChatProject[]>([]);
  const [loaded, setLoaded] = useState(false);

  const loadChats = useCallback(() => {
    chatApi
      .list(spaceId)
      .then((list) => setChats(Array.isArray(list) ? list : []))
      .catch(() => {})
      .finally(() => setLoaded(true));
  }, [spaceId]);
  const loadEmployees = useCallback(() => {
    employeeApi
      .list(spaceId)
      .then((list) => setEmployees(Array.isArray(list) ? list : []))
      .catch(() => {})
      .finally(() => setEmployeesLoaded(true));
  }, [spaceId]);
  const loadRunning = useCallback(() => {
    chatApi
      .pendingAll(spaceId)
      .then((list) => setRunning(headRuns(Array.isArray(list) ? list : [])))
      .catch(() => {});
  }, [spaceId]);
  const loadProjects = useCallback(() => {
    teamApi
      .get<ChatProject[]>(`/team/v1/spaces/${spaceId}/projects`)
      .then((list) => setProjects(Array.isArray(list) ? list : []))
      .catch(() => {});
  }, [spaceId]);

  useEffect(() => {
    loadChats();
    loadEmployees();
    loadProjects();
    loadRunning();
  }, [loadChats, loadEmployees, loadProjects, loadRunning]);

  useTeamEvents((e) => {
    const p = (e.payload ?? {}) as Record<string, unknown>;
    if (e.type === 'reset') {
      loadChats();
      loadEmployees();
      loadProjects();
      loadRunning();
    } else if (e.type.startsWith('chat:')) {
      loadChats();
      loadRunning();
    } else if (e.type.startsWith('run:') && e.type !== 'run:message' && p.chat_id) loadRunning();
    else if (e.type.startsWith('employee:') || e.type.startsWith('member:')) {
      loadEmployees();
      loadChats();
    } else if (e.type.startsWith('project:')) loadProjects();
  });

  return { chats, setChats, employees, employeesLoaded, running, projects, loaded, loadChats };
}
