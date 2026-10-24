import { useTranslation } from 'react-i18next';

import { TeamPage, TeamPlaceholder } from '../components/TeamPage';

export function ChatPage() {
  const { t } = useTranslation('team');
  return (
    <TeamPage title={t('nav.chat')}>
      <TeamPlaceholder />
    </TeamPage>
  );
}
