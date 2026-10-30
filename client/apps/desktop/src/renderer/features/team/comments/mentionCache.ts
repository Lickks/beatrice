/** 提及悬停卡片取任务 / 项目的缓存；单独成文件，登出清缓存（AuthContext）不用拉进整张卡片的依赖 */
import { teamApi } from '../api';

// ponytail: 同一对象 30 秒内只取一次，不跟实时事件失效；要秒级跟上改名再接 issue:updated
const TTL_MS = 30_000;
const cache = new Map<string, { at: number; promise: Promise<unknown> }>();

export function cached<T>(path: string): Promise<T | null> {
  const hit = cache.get(path);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.promise as Promise<T | null>;
  const promise = Promise.resolve()
    .then(() => teamApi.get<T & { id?: string }>(path))
    .then((v) => (v?.id ? v : null))
    .catch(() => {
      // 取失败不缓存，下次悬停重取
      if (cache.get(path)?.promise === promise) cache.delete(path);
      return null;
    });
  cache.set(path, { at: Date.now(), promise });
  return promise;
}

/** 登出 / 换账号、测试时清掉缓存（员工资料卡的缓存由 resetEmployeeProfileCache 清） */
export function resetMentionCache() {
  cache.clear();
}
