/**
 * Team 外壳接深链（beatrice:// 链接、通知、悬浮窗回主窗口……）。Team 模式下 MainLayout 不挂载，没有这一份时
 * 推来的深链和冷启动缓存的那条都没人接。
 * - Team 的目的地（任务、对话、分享链接）就地处理
 * - Solo 的目的地（会话、项目、新建对话、导入、设置）记下来切回 Solo，MainLayout 挂载时取走照原样处理
 */
import { useCallback, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';

import { teamDeepLinkPath } from './nav';
import { useJoinByShareLink } from './spaces/shareLinkJoin';

export type DeepLinkPayload = Parameters<Parameters<Window['electronAPI']['onDeepLinkNavigate']>[0]>[0];

let soloHandoff: DeepLinkPayload | null = null;

/** MainLayout 挂载时取一次：Team 外壳交过来的 Solo 目的地（从 Team 切回 Solo 一定重新挂载 MainLayout） */
export function takeSoloDeepLinkHandoff(): DeepLinkPayload | null {
  const payload = soloHandoff;
  soloHandoff = null;
  return payload;
}

export function TeamDeepLinkHost() {
  const navigate = useNavigate();
  const join = useJoinByShareLink();
  const handle = useCallback(
    (payload: DeepLinkPayload) => {
      if (payload.type === 'team-join') void join(payload.code);
      else if (payload.type === 'team-issue' || payload.type === 'team-chat') navigate(teamDeepLinkPath(payload));
      else {
        soloHandoff = payload;
        navigate('/cc-agent');
      }
    },
    [join, navigate],
  );
  useEffect(() => window.electronAPI.onDeepLinkNavigate(handle), [handle]);
  // 冷启动缓存的那条：Solo、Team 哪个外壳先挂谁取（同 MainLayout 的 pull-on-mount，ref 防严格模式取两次）
  const pulled = useRef(false);
  useEffect(() => {
    if (pulled.current) return;
    pulled.current = true;
    void window.electronAPI.takePendingDeepLink().then((payload) => payload && handle(payload));
  }, [handle]);
  return null;
}
