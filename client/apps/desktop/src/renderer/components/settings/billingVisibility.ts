import { isAwbProductModeEnabled } from '../../../shared/awbProductMode';

export type BillingSettingsIdentity = {
  mode: 'signed-out' | 'local' | 'cloud';
  membershipKind: 'personal' | 'org' | null;
};

export function canAccessBillingSettings(identity: BillingSettingsIdentity): boolean {
  // AWB product mode: no Cindy cloud billing surface (C7).
  if (isAwbProductModeEnabled()) return false;
  return identity.mode === 'cloud' && identity.membershipKind === 'personal';
}
