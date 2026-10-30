import { QuotaRetrySection } from '@/components/settings/QuotaRetrySection';

import { SettingsTab } from './SettingsLayout';

export function RunSettings() {
  return (
    <SettingsTab>
      <QuotaRetrySection mode="team" />
    </SettingsTab>
  );
}
