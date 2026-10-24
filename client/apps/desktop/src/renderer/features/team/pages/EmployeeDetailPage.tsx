import { useTranslation } from 'react-i18next';

import { TeamPage, TeamPlaceholder } from '../components/TeamPage';

export function EmployeeDetailPage() {
  const { t } = useTranslation('team');
  return (
    <TeamPage title={t('nav.employees')}>
      <TeamPlaceholder />
    </TeamPage>
  );
}
