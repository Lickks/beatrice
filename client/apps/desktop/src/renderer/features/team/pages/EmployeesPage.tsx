import { useTranslation } from 'react-i18next';

import { TeamPage, TeamPlaceholder } from '../components/TeamPage';

export function EmployeesPage() {
  const { t } = useTranslation('team');
  return (
    <TeamPage title={t('nav.employees')}>
      <TeamPlaceholder />
    </TeamPage>
  );
}
