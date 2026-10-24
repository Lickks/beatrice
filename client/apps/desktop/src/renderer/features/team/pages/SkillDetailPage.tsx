import { useTranslation } from 'react-i18next';

import { TeamPage, TeamPlaceholder } from '../components/TeamPage';

export function SkillDetailPage() {
  const { t } = useTranslation('team');
  return (
    <TeamPage title={t('nav.skills')}>
      <TeamPlaceholder />
    </TeamPage>
  );
}
