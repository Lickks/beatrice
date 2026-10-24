import { useTranslation } from 'react-i18next';

import { TeamPage, TeamPlaceholder } from '../components/TeamPage';

export function AutopilotDetailPage() {
  const { t } = useTranslation('team');
  return (
    <TeamPage title={t('nav.autopilots')}>
      <TeamPlaceholder />
    </TeamPage>
  );
}
