export const LEGACY_UPGRADE_PROGRESS_CHANNEL = 'local-db:legacy-upgrade-progress';

export interface LegacyUpgradeReport {
  sourceSessions: number;
  presentSessions: number;
  unclaimedPreferences: boolean;
  remainingTables: string[];
  tableCounts: { table: string; source: number; matching: number }[];
}

export type LegacyUpgradeProgress = {
  ownerId: string;
  checked: number;
  total: number;
  report?: LegacyUpgradeReport;
};
