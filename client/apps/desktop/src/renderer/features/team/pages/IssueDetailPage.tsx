import { useTranslation } from 'react-i18next';

import { TeamPage, TeamPlaceholder } from '../components/TeamPage';

export function IssueDetailPage() {
  const { t } = useTranslation('team');
  return (
    <TeamPage title={t('nav.issues')} aside={<TeamPlaceholder />}>
      <TeamPlaceholder />
    </TeamPage>
  );
}
