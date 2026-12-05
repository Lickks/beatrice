export type SoloImPlatform = 'dingtalk' | 'weaver';
export type SoloImEngine = 'claude-code' | 'codex';

export interface SoloImRouting {
  working_dir: string;
  engine: SoloImEngine;
  model: string | null;
}

export type SoloImPermission = 'ask' | 'acceptEdits' | 'auto' | 'bypassPermissions';
export type SoloImEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';

export interface SoloImProjectPreference extends SoloImRouting {
  permission_mode: SoloImPermission;
  effort: SoloImEffort | null;
}

export interface SoloImConnection extends SoloImRouting {
  id: string;
  channel_type: SoloImPlatform;
  bot_name: string;
  recent_session_id: string | null;
  bound: boolean;
  this_device: boolean;
  device_online: boolean;
  connection: { state: 'connected' | 'connecting' | 'error' | 'disconnected'; error: string };
}

export interface SoloImSettings {
  platforms: { type: SoloImPlatform; callback_url: string; fields: { key: string; secret: boolean; min_len: number }[] }[];
  connections: SoloImConnection[];
  projects: SoloImProjectPreference[];
}

export interface SoloImConnectInput extends SoloImRouting {
  channel_type: SoloImPlatform;
  config: Record<string, string>;
}

export interface SoloImPairing {
  message: string;
  expires_at: string;
}
