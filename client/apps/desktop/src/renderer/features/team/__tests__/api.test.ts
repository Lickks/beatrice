import { describe, expect, it } from 'vitest';

import { decodeTeamError, qs } from '../api';

describe('team api helpers', () => {
  it('decodes server errors encoded by main', () => {
    const err = decodeTeamError(
      new Error(`Error invoking remote method 'team:request': Error: {"team":true,"message":"nope","code":"team_admin_required","status":403}`),
    );
    expect([err.message, err.code, err.status]).toEqual(['nope', 'team_admin_required', 403]);
  });

  it('builds query strings skipping empties', () => {
    expect(qs({ a: 1, b: '', c: null, d: 'x y' })).toBe('?a=1&d=x%20y');
  });
});
