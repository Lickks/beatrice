/**
 * 数字员工列表页 / 详情页的数据：员工、团队空间成员、活动运行（算工作负载）。
 * 收到 `employee:*` / `run:*` / `member:*` / `reset` 时重取。
 */
import { useCallback, useEffect, useState } from 'react';

import { decodeTeamError } from '../api';
import { useTeamEvents } from '../events';
import { employeeApi, type EmployeeRun, type SpaceMember, type TeamEmployee } from './types';

const REFRESH_PREFIXES = ['employee:', 'run:', 'member:'];

export function isEmployeeEvent(type: string): boolean {
  return type === 'reset' || REFRESH_PREFIXES.some((p) => type.startsWith(p));
}

export function useSpaceMembers(spaceId: string): SpaceMember[] {
  const [members, setMembers] = useState<SpaceMember[]>([]);
  const load = useCallback(() => {
    employeeApi
      .members(spaceId)
      .then((list) => setMembers(Array.isArray(list) ? list : []))
      .catch(() => setMembers([]));
  }, [spaceId]);
  useEffect(load, [load]);
  useTeamEvents((e) => {
    if (e.type === 'reset' || e.type.startsWith('member:')) load();
  });
  return members;
}

/** 两个名字算不算同名：和服务端一样去首尾空格、不分大小写（库的排序规则不分大小写） */
export const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * 名称在团队空间里是不是已经被占了（归档的也算，和服务端 `_check_name_free` 一样）；输入停 300ms 再比。
 * 只能比自己看得到的员工，看不到的撞名由服务端 `team_employee_name_taken` 兜底。`selfId` 是改名时的自己。
 */
export function useNameTaken(spaceId: string, name: string, selfId?: string): boolean {
  const [employees, setEmployees] = useState<TeamEmployee[]>([]);
  const [settled, setSettled] = useState(name.trim());
  useEffect(() => {
    employeeApi
      .list(spaceId, true)
      .then((list) => setEmployees(Array.isArray(list) ? list : []))
      .catch(() => setEmployees([]));
  }, [spaceId]);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(name.trim()), 300);
    return () => clearTimeout(timer);
  }, [name]);
  return Boolean(settled) && employees.some((e) => sameName(e.name, settled) && e.id !== selfId);
}

export function useEmployees(spaceId: string) {
  const [employees, setEmployees] = useState<TeamEmployee[]>([]);
  const [activeRuns, setActiveRuns] = useState<EmployeeRun[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');

  const refresh = useCallback(() => {
    employeeApi
      .list(spaceId)
      .then((list) => {
        setEmployees(Array.isArray(list) ? list : []);
        setError('');
      })
      .catch((e) => setError(decodeTeamError(e).message))
      .finally(() => setLoaded(true));
    employeeApi
      .activeRuns(spaceId)
      .then((runs) => setActiveRuns(Array.isArray(runs) ? runs : []))
      .catch(() => setActiveRuns([]));
  }, [spaceId]);

  useEffect(refresh, [refresh]);
  useTeamEvents((e) => {
    if (isEmployeeEvent(e.type)) refresh();
  });
  return { employees, activeRuns, loaded, error, refresh };
}
