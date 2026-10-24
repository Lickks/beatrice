import { useTranslation } from 'react-i18next';

import { TeamPage, TeamPlaceholder } from '../components/TeamPage';

export function InboxPage() {
  const { t } = useTranslation('team');
  return (
    <TeamPage title={t('nav.inbox')}>
      <TeamPlaceholder />
    </TeamPage>
  );
}
