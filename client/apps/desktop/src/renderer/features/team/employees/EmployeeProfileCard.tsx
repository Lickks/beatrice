/**
 * 数字员工头像的悬停资料卡（照 Multica AgentProfileCard）：头像、名字、当前负载，描述，引擎 · 模型、Skills、所有者；
 * 右上角悬停才出现的「详情 →」进员工页。Multica 这里写「运行时 / 在线」，我们的员工没有运行时，换成引擎 · 模型和负载。
 * 卡片自己不放头像链接（它就是悬停卡的内容）。数据在打开时才取，同一个对象 30 秒内只取一次。
 */
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useInRouterContext, useNavigate } from 'react-router-dom';

import { teamPath } from '../nav';
import { Avatar } from '@/components/avatar/Avatar';
import { WorkloadBadge } from './EmployeeBits';
import {
  employeeApi,
  ENGINE_LABEL,
  workloadOf,
  type EmployeeRun,
  type TeamEmployee,
} from './types';

const TTL_MS = 30_000;
const cache = new Map<string, { at: number; promise: Promise<unknown> }>();

function cached<T>(key: string, load: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.promise as Promise<T>;
  const promise = Promise.resolve().then(load);
  cache.set(key, { at: Date.now(), promise });
  // 失败不留在缓存里，下次悬停重试
  promise.catch(() => cache.delete(key));
  return promise;
}

export const loadEmployee = (id: string) =>
  cached(`employee:${id}`, () => employeeApi.get(id)).catch(() => null);
/** 取不到负载（没权限、网络错）就不显示，不当成「空闲」 */
const loadActiveRuns = (spaceId: string) =>
  cached(`runs:${spaceId}`, () => employeeApi.activeRuns(spaceId)).catch(() => null);

/** 登出 / 换账号、测试时清掉缓存，避免上一个账号的员工和负载漏给下一个 */
export function resetEmployeeProfileCache() {
  cache.clear();
}

export function EmployeeProfileCard({ employeeId }: { employeeId: string }) {
  const { t } = useTranslation('teamEmployees');
  const inRouter = useInRouterContext();
  const [emp, setEmp] = useState<TeamEmployee | null | undefined>(undefined);
  const [runs, setRuns] = useState<EmployeeRun[] | null>(null);
  useEffect(() => {
    let alive = true;
    void loadEmployee(employeeId).then((e) => {
      if (!alive) return;
      setEmp(e);
      if (e && !e.archived_at) void loadActiveRuns(e.space_id).then((r) => alive && setRuns(r));
    });
    return () => {
      alive = false;
    };
  }, [employeeId]);

  if (emp === undefined) {
    return <div className="h-10 animate-pulse rounded bg-[var(--surface-chip)]" aria-busy />;
  }
  if (!emp)
    return <p className="text-12 text-[var(--text-secondary)]">{t('profileCard.unavailable')}</p>;
  const skills = emp.skills.filter((s) => s.enabled).map((s) => s.name);
  const load = runs ? workloadOf(runs, emp.id) : null;
  return (
    <div className="group flex flex-col gap-3 text-left" data-hover-card="employee">
      <div className="flex items-start gap-3">
        <Avatar kind="employee" avatar={emp.avatar} name={emp.name} size="xl" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-13 font-semibold text-[var(--text-primary)]">
              {emp.name}
            </span>
            {emp.archived_at && (
              <span className="shrink-0 rounded-md bg-[var(--surface-chip)] px-1.5 py-0.5 text-11 font-medium text-[var(--text-secondary)]">
                {t('profileCard.archived')}
              </span>
            )}
          </div>
          {load && <WorkloadBadge {...load} />}
        </div>
        {!emp.archived_at && inRouter && <DetailLink employee={emp} />}
      </div>
      {emp.description && (
        <p className="line-clamp-2 text-[var(--text-secondary)]">{emp.description}</p>
      )}
      <div className="flex flex-col gap-1.5">
        <Meta label={t('profileCard.engineModel')}>
          {ENGINE_LABEL[emp.engine] ?? emp.engine} · {emp.model}
        </Meta>
        {skills.length > 0 && <Meta label={t('profileCard.skills')}>{skills.join('、')}</Meta>}
        {emp.owner_name && <Meta label={t('profileCard.owner')}>{emp.owner_name}</Meta>}
      </div>
    </div>
  );
}

function Meta({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline gap-2">
      <span className="w-20 shrink-0 text-[var(--text-secondary)]">{label}</span>
      <span
        className="min-w-0 truncate text-[var(--text-primary)]"
        title={typeof children === 'string' ? children : undefined}
      >
        {children}
      </span>
    </div>
  );
}

function DetailLink({ employee }: { employee: TeamEmployee }) {
  const { t } = useTranslation('teamEmployees');
  const navigate = useNavigate();
  return (
    <button
      type="button"
      className="mr-1 mt-0.5 shrink-0 text-12 text-[var(--msg-link)] opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100"
      onClick={() =>
        navigate(teamPath(employee.space_id, `employees/${encodeURIComponent(employee.id)}`))
      }
    >
      {t('profileCard.detailLink')}
    </button>
  );
}
