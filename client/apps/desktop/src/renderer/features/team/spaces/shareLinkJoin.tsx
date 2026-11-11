/**
 * 打开团队空间分享链接（照 Multica /join 页）：预览 → 确认加入 → 进入空间。两处入口共用：
 * `beatrice://team/join/<码>` 深链（TeamJoinLinkHost，Solo、Team 两个外壳都挂），和切换器里「通过链接加入」粘贴。
 * 已是成员直接进去；链接失效、过期给错误提示。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Input } from '@/components/ui/input';
import { useAuth } from '@/contexts/AuthContext';
import { toast } from '@/lib/toast';

import { teamApi } from '../api';
import { saveMode, teamMode } from '../modeStore';
import { teamPath } from '../nav';
import { teamQueryClient } from '../query/client';
import { spaceListOptions } from '../query/queries';
import type { TeamSpace } from '../useTeamSpaces';
import { spaceErrorText } from './spaceForm';

interface SharePreview {
  space_name: string;
  space_icon: string;
  role: 'admin' | 'member';
  creator_name: string;
  already_member: boolean;
  space_id?: string;
}

/** 从粘贴的内容里取出链接码：网页地址 `?code=`、`beatrice://team/join/<码>` 或码本身。 */
export function parseShareCode(text: string): string | null {
  const raw = text.trim();
  const match = /(?:[?&]code=|team\/join\/)([0-9a-f]{24})(?![0-9a-f])/i.exec(raw) ?? /^([0-9a-f]{24})$/i.exec(raw);
  return match ? match[1].toLowerCase() : null;
}

export function useJoinByShareLink(): (code: string) => Promise<void> {
  const { t } = useTranslation('teamSpaces');
  const { confirm } = useConfirmDialog();
  const navigate = useNavigate();
  const { dataOwnerId } = useAuth();
  return useCallback(async (code: string) => {
    const enter = (spaceId: string) => {
      saveMode(dataOwnerId, teamMode(spaceId));
      navigate(teamPath(spaceId, 'inbox'));
    };
    let info: SharePreview;
    try {
      info = await teamApi.get<SharePreview>(`/team/v1/share-links/${encodeURIComponent(code)}`);
    } catch (error) {
      toast.error(spaceErrorText(t, error));
      return;
    }
    if (info.already_member && info.space_id) {
      toast.info(t('shareLinks.alreadyMember', { name: info.space_name }));
      enter(info.space_id);
      return;
    }
    const ok = await confirm({
      title: t('shareLinks.joinTitle', { name: info.space_name }),
      description: t('shareLinks.joinDesc', { inviter: info.creator_name, role: t(`roles.${info.role}`) }),
      confirmText: t('shareLinks.join'),
    });
    if (!ok) return;
    try {
      const { space } = await teamApi.post<{ space: TeamSpace }>('/team/v1/share-links/join', { code });
      // 先写进列表缓存：TeamLayout 发现当前空间不在列表里会把人弹回 Solo
      teamQueryClient.setQueryData(spaceListOptions().queryKey, (prev) =>
        prev?.some((s) => s.id === space.id) ? prev : [...(prev ?? []), space],
      );
      void teamQueryClient.invalidateQueries({ queryKey: spaceListOptions().queryKey });
      toast.success(t('shareLinks.joined', { name: space.name }));
      enter(space.id);
    } catch (error) {
      toast.error(spaceErrorText(t, error));
    }
  }, [confirm, dataOwnerId, navigate, t]);
}

/** 接 `beatrice://team/join/<码>`：在跑时的推送 + 冷启动时缓存的那条。只挂在主窗口的两个外壳里。 */
export function TeamJoinLinkHost() {
  const join = useJoinByShareLink();
  useEffect(
    () => window.electronAPI.onDeepLinkNavigate((payload) => {
      if (payload.type === 'team-join') void join(payload.code);
    }),
    [join],
  );
  const pulled = useRef(false);
  useEffect(() => {
    if (pulled.current) return;
    pulled.current = true;
    void window.electronAPI.takePendingTeamJoin().then((payload) => payload && join(payload.code));
  }, [join]);
  return null;
}

function PasteField({ onChange }: { onChange: (value: string) => void }) {
  const { t } = useTranslation('teamSpaces');
  const [value, setValue] = useState('');
  return (
    <Input className="w-full" value={value} autoFocus ariaLabel={t('shareLinks.pastePlaceholder')}
      placeholder={t('shareLinks.pastePlaceholder')}
      onChange={(next) => {
        setValue(next);
        onChange(next);
      }} />
  );
}

/** 切换器「通过链接加入」：粘贴链接 → 同一套预览确认。 */
export function usePasteShareLink(): () => Promise<void> {
  const { t } = useTranslation('teamSpaces');
  const { confirm } = useConfirmDialog();
  const join = useJoinByShareLink();
  return useCallback(async () => {
    let pasted = '';
    const ok = await confirm({
      title: t('shareLinks.pasteTitle'),
      description: t('shareLinks.pasteDesc'),
      content: <PasteField onChange={(value) => { pasted = value; }} />,
      confirmText: t('shareLinks.next'),
    });
    if (!ok) return;
    const code = parseShareCode(pasted);
    if (!code) {
      toast.error(t('shareLinks.pasteInvalid'));
      return;
    }
    await join(code);
  }, [confirm, join, t]);
}
