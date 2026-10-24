/**
 * 团队空间表单的公共规则，与控制面 awb_cp/team/spaces.py 保持一致。
 */
import type { TFunction } from 'i18next';

import { decodeTeamError } from '../api';

export const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const MAX_SLUG = 64;

/** 名称 → slug：非字母数字折成连字符（中文等名称得到空串，需要手填）。 */
export function nameToSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, MAX_SLUG)
    .replace(/-$/, '');
}

/** slug → 默认任务前缀：字母数字取前 4 位转大写（服务端 default_prefix）。 */
export function prefixFromSlug(slug: string): string {
  return slug.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 4).toUpperCase();
}

/** 输入框里的任务前缀：只留大写字母数字，最多 10 位。 */
export function normalizePrefix(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
}

/** 服务端错误码 → 文案；没有对应文案时用服务端原话。 */
export function spaceErrorText(t: TFunction, error: unknown): string {
  const e = decodeTeamError(error);
  return t(`errors.${e.code}`, { defaultValue: e.message || t('errors.generic') });
}
