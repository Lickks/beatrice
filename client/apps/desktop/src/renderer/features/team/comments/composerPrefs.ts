/**
 * 评论框的个人偏好（照 Multica comment-composer-store），只存本机：
 * - `sticky`：任务详情底部的评论框吸在中栏底部（默认开）
 * - `runningReply`：评论发给正在运行的数字员工时默认怎么处理——织进当前这一轮（steer，默认）或本轮结束后开始（after_run）；
 *   每条消息发送前仍可单独改
 *
 * 入口在团队空间设置「个人 · 评论」（pages/settings/CommentsSettings）。
 */
import { useSyncExternalStore } from 'react';

export type RunningReply = 'steer' | 'after_run';

export interface ComposerPrefs {
  sticky: boolean;
  runningReply: RunningReply;
}

const STORAGE_KEY = 'beatrice.team.commentComposer.v1';

function read(): ComposerPrefs {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') as Partial<ComposerPrefs>;
    return { sticky: raw.sticky !== false, runningReply: raw.runningReply === 'after_run' ? 'after_run' : 'steer' };
  } catch {
    return { sticky: true, runningReply: 'steer' };
  }
}

let prefs: ComposerPrefs | null = null;
const listeners = new Set<() => void>();
const current = () => (prefs ??= read());

export function setComposerPrefs(patch: Partial<ComposerPrefs>) {
  prefs = { ...current(), ...patch };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // 存不下就只在这次打开期间生效
  }
  listeners.forEach((l) => l());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useComposerPrefs(): ComposerPrefs {
  return useSyncExternalStore(subscribe, current);
}

/** 测试用：丢掉内存缓存，下次从 localStorage 重读。 */
export function resetComposerPrefsForTest() {
  prefs = null;
}
