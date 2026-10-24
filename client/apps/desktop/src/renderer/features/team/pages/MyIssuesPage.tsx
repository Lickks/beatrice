import { useTranslation } from 'react-i18next';

import { TeamPage, TeamPlaceholder } from '../components/TeamPage';

export function MyIssuesPage() {
  const { t } = useTranslation('team');
  return (
    <TeamPage title={t('nav.myIssues')}>
      <TeamPlaceholder />
    </TeamPage>
  );
}
