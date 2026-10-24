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
