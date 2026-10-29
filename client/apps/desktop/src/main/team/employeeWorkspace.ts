/**
 * 管理者打开数字员工的工位（ADR-0028）。工位票只留在 main：渲染层拿到的是 `awb-employee:<id>`
 * 这个 remoteHostId，文件浏览和终端拿它走员工归属节点（见 `awb/nodeScope.ts`）。
 */

import {
  employeeRemoteHostId,
  type EmployeeWorkspaceEntry,
  type EmployeeWorkspaceOpenResult,
} from '../../shared/awbProfile.js';
import { setEmployeeTicket } from '../awb/nodeScope.js';
import { teamRequest, TeamHttpError } from './teamHttp.js';

interface AccessResponse {
  node: { id: string; url: string };
  token: string;
  workspaces: EmployeeWorkspaceEntry[];
  focus: EmployeeWorkspaceOpenResult['focus'];
}

export async function openEmployeeWorkspace(
  employeeId: string,
  runId: string | null,
): Promise<EmployeeWorkspaceOpenResult> {
  if (!/^[\w-]+$/.test(employeeId)) throw new TeamHttpError('invalid employee id', 'invalid_params', 400);
  const res = await teamRequest<AccessResponse>(
    'POST',
    `/team/v1/employees/${employeeId}/workspace-access`,
    runId ? { run_id: runId } : {},
  );
  setEmployeeTicket(employeeId, {
    endpoint: { baseUrl: res.node.url, accessToken: res.token },
    // 票过期（4401 / 401）时重签；控制面会再判一次能不能管
    refresh: async () => {
      await openEmployeeWorkspace(employeeId, null);
    },
  });
  return {
    remoteHostId: employeeRemoteHostId(employeeId),
    workspaces: res.workspaces,
    focus: res.focus,
  };
}
