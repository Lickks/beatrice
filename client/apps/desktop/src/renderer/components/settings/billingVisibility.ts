import { isAwbProductModeEnabled } from '../../../shared/awbProductMode';

export type BillingSettingsIdentity = {
  mode: 'signed-out' | 'local' | 'cloud';
  membershipKind: 'personal' | 'org' | null;
};

export function canAccessBillingSettings(identity: BillingSettingsIdentity): boolean {
  // AWB product mode: no Cindy cloud billing surface (C7), but the tab is
  // repurposed to show the operator's personal model usage (AwbUsageSection),
  // so it stays reachable.
  if (isAwbProductModeEnabled()) return true;
  return identity.mode === 'cloud' && identity.membershipKind === 'personal';
}
