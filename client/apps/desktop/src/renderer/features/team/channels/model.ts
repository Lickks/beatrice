/**
 * 聊天工具渠道（ADR-0043）：数字员工连钉钉、泛微 E10 的机器人。控制面配了 AWB_CHANNEL_SECRET_KEY 才开放，
 * 没开放时 `GET /team/v1/channels/config` 返回 `enabled: false`，「集成」页签和「消息渠道」设置页都不出现。
 */
import { teamApi } from '../api';

export type ChannelType = 'dingtalk' | 'weaver';
export const CHANNEL_TYPES: readonly ChannelType[] = ['dingtalk', 'weaver'];

export interface ChannelField {
  key: string;
  secret: boolean;
  min_len: number;
}

export interface ChannelTypeConfig {
  type: ChannelType;
  fields: ChannelField[];
  /** 平台收发适配器有没有接上；没接上时连接状态一直是 unsupported（尚未接通） */
  adapter_ready: boolean;
}

export interface ChannelsConfig {
  enabled: boolean;
  types: ChannelTypeConfig[];
}

export type ConnectionState = 'connected' | 'connecting' | 'error' | 'disconnected' | 'unsupported';

export interface ChannelInstallation {
  id: string;
  space_id: string;
  employee_id: string;
  channel_type: string;
  /** 不保密的配置（钉钉 AppKey）；密钥不回 */
  config: Record<string, string>;
  bot_name: string;
  installer_id: string;
  created_at: string;
  connection: { state: ConnectionState; error: string };
  can_manage: boolean;
}

export const channelApi = {
  connect: (employeeId: string, channelType: ChannelType, config: Record<string, string>) =>
    teamApi.post<ChannelInstallation>(`/team/v1/employees/${encodeURIComponent(employeeId)}/channels`, {
      channel_type: channelType,
      config,
    }),
  disconnect: (installationId: string) => teamApi.del(`/team/v1/channels/${encodeURIComponent(installationId)}`),
};
