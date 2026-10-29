/**
 * 各功能页的 key 工厂和 queryOptions（Skills / MCP / 模板 / 设置页 / 自动化 / 小队 / 目标 / 用量 / 员工详情 / 项目详情…）。
 * 形状照 Multica：`["workspaces", spaceId, "skills", "detail", id]`；挂在 `workspaceKeys.employees|squads` 之下的（员工详情、小队详情）
 * 随外壳规则的前缀失效一起刷新，不另写事件。失效规则在 `pageRealtime.ts`，页面里不再自己订阅事件。
 *
 * 没有事件可依赖的（员工工位上的本地 Skill / 本地 MCP、成员候选）`staleTime: 0`：挂载时先显示缓存、同时重取。
 */
import { queryOptions } from '@tanstack/react-query';

import { teamApi } from '../api';
import type { LibraryMcpServer, LocalMcpServer } from '../mcp/mcp';
import type { EmployeeSkill, LocalSkill, SkillVersion, SkillVersionDetail, TeamSkill, TeamSkillDetail } from '../skills/skills';
import type { TeamTemplate } from '../templates/model';
import type { TeamProperty } from '../issues/types';

const base = (spaceId: string) => `/team/v1/spaces/${encodeURIComponent(spaceId)}`;
const array = <T>(value: T[] | null | undefined): T[] => (Array.isArray(value) ? value : []);

// ---------------------------------------------------------------------------
// Skills
// ---------------------------------------------------------------------------

export const skillKeys = {
  all: (spaceId: string) => ['workspaces', spaceId, 'skills'] as const,
  list: (spaceId: string) => ['workspaces', spaceId, 'skills', 'list'] as const,
  detail: (spaceId: string, skillId: string) => ['workspaces', spaceId, 'skills', 'detail', skillId] as const,
  versions: (spaceId: string, skillId: string) => ['workspaces', spaceId, 'skills', 'versions', skillId] as const,
  detailAll: (spaceId: string) => ['workspaces', spaceId, 'skills', 'detail'] as const,
  /** 某名员工挂的 Skill */
  employee: (spaceId: string, employeeId: string) => ['workspaces', spaceId, 'skills', 'employee', employeeId] as const,
  employeeAll: (spaceId: string) => ['workspaces', spaceId, 'skills', 'employee'] as const,
  /** 员工工位上自带的 Skill：没有事件，每次进来重取 */
  local: (spaceId: string, employeeId: string) => ['workspaces', spaceId, 'local-skills', employeeId] as const,
  /** 某一版的内容，写下就不变，不挂在会被事件失效的前缀下 */
  versionDetail: (spaceId: string, skillId: string, version: number | null) => ['skill-versions', spaceId, skillId, version] as const,
};

export const skillListOptions = (spaceId: string) =>
  queryOptions({
    queryKey: skillKeys.list(spaceId),
    queryFn: async () => array(await teamApi.get<TeamSkill[]>(`${base(spaceId)}/skills`)),
    enabled: !!spaceId,
  });
export const skillDetailOptions = (spaceId: string, skillId: string) =>
  queryOptions({
    queryKey: skillKeys.detail(spaceId, skillId),
    queryFn: () => teamApi.get<TeamSkillDetail>(`/team/v1/skills/${encodeURIComponent(skillId)}`),
    enabled: !!skillId,
    retry: false,
  });
export const skillVersionsOptions = (spaceId: string, skillId: string, enabled: boolean) =>
  queryOptions({
    queryKey: skillKeys.versions(spaceId, skillId),
    queryFn: async () => array(await teamApi.get<SkillVersion[]>(`/team/v1/skills/${encodeURIComponent(skillId)}/versions`)),
    enabled: enabled && !!skillId,
  });
export const skillVersionDetailOptions = (spaceId: string, skillId: string, version: number | null) =>
  queryOptions({
    queryKey: skillKeys.versionDetail(spaceId, skillId, version),
    queryFn: () => teamApi.get<SkillVersionDetail>(`/team/v1/skills/${encodeURIComponent(skillId)}/versions/${version}`),
    enabled: !!skillId && version !== null,
    retry: false,
  });
export const employeeSkillsOptions = (spaceId: string, employeeId: string) =>
  queryOptions({
    queryKey: skillKeys.employee(spaceId, employeeId),
    queryFn: async () => array(await teamApi.get<EmployeeSkill[]>(`/team/v1/employees/${encodeURIComponent(employeeId)}/skills`)),
    enabled: !!employeeId,
  });
export const localSkillsOptions = (spaceId: string, employeeId: string) =>
  queryOptions({
    queryKey: skillKeys.local(spaceId, employeeId),
    queryFn: async () => array(await teamApi.get<LocalSkill[]>(`/team/v1/employees/${encodeURIComponent(employeeId)}/local-skills`)),
    staleTime: 0,
  });

// ---------------------------------------------------------------------------
// MCP
// ---------------------------------------------------------------------------

export const mcpKeys = {
  library: (spaceId: string) => ['workspaces', spaceId, 'mcp-servers'] as const,
  assigned: (employeeId: string) => ['employee-mcp', employeeId, 'assigned'] as const,
  local: (employeeId: string) => ['employee-mcp', employeeId, 'local'] as const,
};
// ponytail: MCP 库和员工挂载没有对应的实时事件，进来时重取；要做到别人改了立刻变，需要服务端发 mcp 事件
export const mcpLibraryOptions = (spaceId: string) =>
  queryOptions({
    queryKey: mcpKeys.library(spaceId),
    queryFn: async () => array(await teamApi.get<LibraryMcpServer[]>(`${base(spaceId)}/mcp-servers`)),
    enabled: !!spaceId,
    staleTime: 0,
  });
export const mcpAssignedOptions = (employeeId: string) =>
  queryOptions({
    queryKey: mcpKeys.assigned(employeeId),
    queryFn: async () => array(await teamApi.get<LibraryMcpServer[]>(`/team/v1/employees/${encodeURIComponent(employeeId)}/mcp-servers`)),
    enabled: !!employeeId,
    staleTime: 0,
  });
export const mcpLocalOptions = (employeeId: string) =>
  queryOptions({
    queryKey: mcpKeys.local(employeeId),
    queryFn: async () => array(await teamApi.get<LocalMcpServer[]>(`/team/v1/employees/${encodeURIComponent(employeeId)}/local-mcp-servers`)),
    enabled: !!employeeId,
    staleTime: 0,
  });

// ---------------------------------------------------------------------------
// 模板、标签（按资源类型）、属性（含归档）、通知偏好、成员候选
// ---------------------------------------------------------------------------

export const templateKeys = {
  all: () => ['templates'] as const,
  list: () => ['templates', 'list'] as const,
};
export const templateListOptions = () =>
  queryOptions({
    queryKey: templateKeys.list(),
    queryFn: async () => array(await teamApi.get<TeamTemplate[]>('/team/v1/templates')),
  });

export interface LabelRow {
  id: string;
  name: string;
  color: string;
  description: string;
  updated_at: string;
  usage_count?: number;
}
/** 挂在 `labelKeys.list` 之下，`label:` 事件的前缀失效一起带上 */
export const typedLabelListOptions = (spaceId: string, type: 'issue' | 'skill') =>
  queryOptions({
    queryKey: ['labels', spaceId, 'list', type] as const,
    queryFn: async () => array(await teamApi.get<LabelRow[]>(`${base(spaceId)}/labels?resource_type=${type}`)),
    enabled: !!spaceId,
  });
export const propertyAllOptions = (spaceId: string) =>
  queryOptions({
    queryKey: ['properties', spaceId, 'list', 'with-archived'] as const,
    queryFn: async () => array(await teamApi.get<TeamProperty[]>(`${base(spaceId)}/properties?include_archived=true`)),
    enabled: !!spaceId,
  });

export type NotificationPrefs = Partial<Record<string, 'all' | 'muted'>>;
export const notificationPrefsOptions = (spaceId: string) =>
  queryOptions({
    queryKey: ['workspaces', spaceId, 'notification-preferences'] as const,
    queryFn: async () => (await teamApi.get<{ preferences?: NotificationPrefs }>(`${base(spaceId)}/notification-preferences`))?.preferences ?? {},
    enabled: !!spaceId,
  });
