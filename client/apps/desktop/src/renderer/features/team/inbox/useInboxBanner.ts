/**
 * 收件箱系统横幅（照 Multica use-realtime-sync 的 inbox:new）：桌面不在前台时，新通知弹系统横幅；
 * 按通知所属团队空间的「系统通知」偏好（system_notifications: muted）决定弹不弹；
 * 点击横幅把窗口拉到前台、打开收件箱并选中这一项（`inbox?issue=<任务 id，没有任务时是通知 id>`），标为已读。挂在 TeamLayout。
 */
import { useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';

import { teamApi } from '../api';
import { useTeamEvents } from '../events';
import { teamPath } from '../nav';

interface NewItem {
  id: string;
  space_id?: string;
  issue_id?: string | null;
  title?: string;
  body?: string;
}

export function useInboxBanner(): void {
  const navigate = useNavigate();
  /** route → 通知 id，点击后标已读 */
  const pending = useRef(new Map<string, string>());

  useTeamEvents((e) => {
    if (e.type !== 'inbox:new' || document.hasFocus()) return;
    const item = (e.payload as { item?: NewItem } | undefined)?.item;
    const spaceId = item?.space_id || e.space_id;
    if (!item?.id || !spaceId || !window.electronAPI?.team?.notify) return;
    void teamApi
      .get<{ preferences?: Record<string, string> }>(`/team/v1/spaces/${encodeURIComponent(spaceId)}/notification-preferences`)
      .catch(() => null) // 取不到偏好按默认（开）
      .then((res) => {
        if (res?.preferences?.system_notifications === 'muted') return;
        const route = teamPath(spaceId, `inbox?issue=${encodeURIComponent(item.issue_id || item.id)}`);
        pending.current.set(route, item.id);
        return window.electronAPI.team.notify({ title: item.title || 'Beatrice', body: item.body || '', route });
      });
  });

  useEffect(
    () =>
      window.electronAPI?.team?.onNavigate?.((route) => {
        navigate(route);
        const id = pending.current.get(route);
        if (!id) return;
        pending.current.delete(route);
        void teamApi.post(`/team/v1/inbox/${encodeURIComponent(id)}/read`).catch(() => {});
      }),
    [navigate],
  );
}
