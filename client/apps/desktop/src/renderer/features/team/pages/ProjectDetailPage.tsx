import { useTranslation } from 'react-i18next';

import { TeamPage, TeamPlaceholder } from '../components/TeamPage';

export function ProjectDetailPage() {
  const { t } = useTranslation('team');
  return (
    <TeamPage title={t('nav.projects')}>
      <TeamPlaceholder />
    </TeamPage>
  );
}
