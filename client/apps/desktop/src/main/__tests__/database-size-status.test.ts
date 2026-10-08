import { describe, expect, it } from 'vitest';

import { collectDatabaseSizeStatus } from '../database-size-status';

const file = (size: number) => ({ isFile: () => true, size });

describe('collectDatabaseSizeStatus', () => {
  it('sums the database and its existing sidecar files', () => {
    const sizes: Record<string, number> = { '/db/a.sqlite': 100, '/db/a.sqlite-wal': 20 };
    const status = collectDatabaseSizeStatus({
      getCurrentDbPath: () => '/db/a.sqlite',
      statSync: (p) => {
        if (!(p in sizes)) throw new Error('ENOENT');
        return file(sizes[p]);
      },
    });
    expect(status).toEqual({ databaseBytes: 120 });
  });

  it('reports unknown when no database is open or no file exists', () => {
    expect(collectDatabaseSizeStatus({ getCurrentDbPath: () => null })).toEqual({
      databaseBytes: null,
    });
    expect(
      collectDatabaseSizeStatus({
        getCurrentDbPath: () => '/db/missing.sqlite',
        statSync: () => {
          throw new Error('ENOENT');
        },
      }),
    ).toEqual({ databaseBytes: null });
  });
});
