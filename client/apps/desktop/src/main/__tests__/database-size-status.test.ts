import { describe, expect, it } from 'vitest';

import { collectDatabaseSizeStatus } from '../database-size-status';

const file = (size: number) => ({ isFile: () => true, size });

const noUser = { getCurrentUserId: () => null, resolveDbPathForUser: (id: string) => `/db/${id}.sqlite` };

describe('collectDatabaseSizeStatus', () => {
  it('sums the database and its existing sidecar files', () => {
    const sizes: Record<string, number> = { '/db/a.sqlite': 100, '/db/a.sqlite-wal': 20 };
    const status = collectDatabaseSizeStatus({
      ...noUser,
      getCurrentDbPath: () => '/db/a.sqlite',
      statSync: (p) => {
        if (!(p in sizes)) throw new Error('ENOENT');
        return file(sizes[p]);
      },
    });
    expect(status).toEqual({ databaseBytes: 120 });
  });

  it('measures the current account database while the worker owns the connection', () => {
    const sizes: Record<string, number> = { '/db/u1.sqlite': 300, '/db/u1.sqlite-shm': 5 };
    const status = collectDatabaseSizeStatus({
      getCurrentDbPath: () => null,
      getCurrentUserId: () => 'u1',
      resolveDbPathForUser: (id) => `/db/${id}.sqlite`,
      statSync: (p) => {
        if (!(p in sizes)) throw new Error('ENOENT');
        return file(sizes[p]);
      },
    });
    expect(status).toEqual({ databaseBytes: 305 });
  });

  it('reports unknown when no account is active or no file exists', () => {
    expect(collectDatabaseSizeStatus({ ...noUser, getCurrentDbPath: () => null })).toEqual({
      databaseBytes: null,
    });
    expect(
      collectDatabaseSizeStatus({
        ...noUser,
        getCurrentDbPath: () => '/db/missing.sqlite',
        statSync: () => {
          throw new Error('ENOENT');
        },
      }),
    ).toEqual({ databaseBytes: null });
  });
});
