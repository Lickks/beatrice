import { useTranslation } from 'react-i18next';

import { TeamPage, TeamPlaceholder } from '../components/TeamPage';

export function SquadDetailPage() {
  const { t } = useTranslation('team');
  return (
    <TeamPage title={t('nav.squads')}>
      <TeamPlaceholder />
    </TeamPage>
  );
}
