/**
 * Team Skills 的类型与小工具（控制面接口见 server/control-plane/awb_cp/team/skills.py）。
 */
import type { TFunction } from 'i18next';
import { useCallback, useEffect, useState } from 'react';

import { decodeTeamError, teamApi } from '../api';
import { useTeamEvents } from '../events';

export type SkillOriginType = 'github' | 'skills_sh' | 'clawhub' | 'runtime_local';

export interface SkillOrigin {
  type: SkillOriginType;
  source_url?: string;
  employee_id?: string;
  provider?: string;
  source_path?: string;
}

export interface TeamSkill {
  id: string;
  space_id: string;
  name: string;
  description: string;
  origin: SkillOrigin | null;
  created_by: string;
  created_by_name: string;
  created_at: string;
  updated_at: string;
  employee_count: number;
  can_manage: boolean;
  labels: SkillLabel[];
}

/** resource_type=skill 的标签 */
export interface SkillLabel {
  id: string;
  space_id: string;
  name: string;
  color: string;
  description: string;
}

/** 数字员工工位里自带的 skill（GET /employees/{id}/local-skills） */
export interface LocalSkill {
  name: string;
  description: string;
  provider: string;
  path: string;
  disabled: boolean;
}

export interface SkillFile {
  id: string;
  path: string;
  content: string;
  size: number;
}

export interface SkillEmployee {
  id: string;
  name: string;
  avatar: string;
  enabled: boolean;
  can_manage: boolean;
}

export interface TeamSkillDetail extends TeamSkill {
  content: string;
  files: SkillFile[];
  employees: SkillEmployee[];
}

export interface EmployeeSkill {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  origin: SkillOrigin | null;
}

export interface ImportResult {
  status: 'created' | 'updated' | 'skipped';
  skill?: TeamSkillDetail;
}

export interface ExistingSkill {
  id: string;
  name: string;
  can_overwrite: boolean;
}

export type OnConflict = 'fail' | 'overwrite' | 'rename' | 'skip';

export const REFRESHABLE: SkillOriginType[] = ['github', 'skills_sh', 'clawhub'];
export const SKILL_MD = 'SKILL.md';

/** 来源文案的 key：没有托管来源（手动、压缩包）一律算「手动」。 */
export function originKey(origin: SkillOrigin | null | undefined): string {
  return `origin.${origin?.type ?? 'manual'}`;
}

export function skillErrorText(t: TFunction, error: unknown): string {
  const e = decodeTeamError(error);
  return t(`errors.${e.code}`, { defaultValue: e.message || t('errors.generic') });
}

/** 导入撞名时服务端带回的已有 skill；不是撞名返回 null。 */
export function conflictOf(error: unknown): ExistingSkill | null {
  const e = decodeTeamError(error);
  if (e.code !== 'team_skill_name_taken') return null;
  const data = e.data as { existing_skill?: ExistingSkill } | undefined;
  return data?.existing_skill ?? null;
}

export function readFileBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error('read failed'));
    reader.onload = () => {
      const url = String(reader.result ?? '');
      resolve(url.slice(url.indexOf(',') + 1));
    };
    reader.readAsDataURL(file);
  });
}

/** 取数据并在相关实时事件（skill:* / employee:* / reset）后重取。 */
export function useTeamResource<T>(path: string | null, initial: T, refetchOn: (type: string) => boolean) {
  const [data, setData] = useState<T>(initial);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(() => {
    if (!path) return;
    teamApi
      .get<T>(path)
      .then((value) => {
        setData(value);
        setError(null);
      })
      .catch(setError)
      .finally(() => setLoading(false));
  }, [path]);

  useEffect(refresh, [refresh]);
  useTeamEvents((e) => {
    if (e.type === 'reset' || refetchOn(e.type)) refresh();
  });
  return { data, error, loading, refresh, setData };
}

export const isSkillOrEmployeeEvent = (type: string) => type.startsWith('skill:') || type.startsWith('employee:');
