/** File references in messages use the project in effect when they were recorded. */
export interface SessionProjectFileBoundary {
  through: number | null;
  workingDir: string;
  remoteHostId: string | null;
}

export function historicalProjectFileBoundary(
  history: readonly SessionProjectFileBoundary[] | null | undefined,
  createdAt: string | undefined,
): SessionProjectFileBoundary | undefined {
  if (!history?.length || !createdAt) return undefined;
  const timestamp = Date.parse(createdAt);
  return history.find(entry => entry.through !== null && timestamp <= entry.through);
}
