/**
 * Central capability boundary for services owned by the Beatrice account plane.
 *
 * Public CDN/endpoint manifests, updates and anonymous TapDB deliberately do
 * not use this gate. Account services must check it at their main-process
 * boundary even when the renderer also hides their entry point.
 */
// Modified by the Beatrice project.
import {
  getActiveAppSession,
  isAppSessionBoundaryPending,
  type AppSessionMode,
} from './appSessionState.js';
import { throwIpcError } from './utils/ipcValidate.js';

export interface AppCapabilities {
  canUseBeatriceAccountServices: boolean;
  canUseBeatriceGateway: boolean;
  canUseDeviceLink: boolean;
  canUseSkillHubCloud: boolean;
  canUseBeatriceOAuthBroker: boolean;
  canUseBeatriceHeartbeat: boolean;
}

export function deriveAppCapabilities(
  mode: AppSessionMode,
  boundaryPending = false,
): AppCapabilities {
  const cloud = mode === 'cloud' && !boundaryPending;
  return {
    canUseBeatriceAccountServices: cloud,
    canUseBeatriceGateway: cloud,
    canUseDeviceLink: cloud,
    canUseSkillHubCloud: cloud,
    canUseBeatriceOAuthBroker: cloud,
    canUseBeatriceHeartbeat: cloud,
  };
}

export function getAppCapabilities(): AppCapabilities {
  return deriveAppCapabilities(
    getActiveAppSession().mode,
    isAppSessionBoundaryPending(),
  );
}

export function requireAppCapability(
  capability: keyof AppCapabilities,
  message = 'This feature requires a Beatrice account.',
): void {
  if (getAppCapabilities()[capability]) return;
  if (isAppSessionBoundaryPending()) {
    throwIpcError(
      'PRECONDITION_FAILED',
      'App session is switching; retry after the owner boundary settles.',
    );
  }
  throwIpcError('PERMISSION_DENIED', message);
}
