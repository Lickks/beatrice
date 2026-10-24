// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';

import { loadMode, modeHomePath, modeSpaceId, saveMode, teamMode } from '../modeStore';

describe('team modeStore', () => {
  beforeEach(() => localStorage.clear());

  it('defaults to solo and restores the last saved mode synchronously', () => {
    expect(loadMode('u1')).toBe('solo');
    saveMode('u1', teamMode('s1'));
    expect(loadMode('u1')).toBe('team:s1');
    saveMode('u1', 'solo');
    expect(loadMode('u1')).toBe('solo');
  });

  it('keeps modes separate per account', () => {
    saveMode('u1', teamMode('s1'));
    saveMode('u2', teamMode('s2'));
    expect(loadMode('u1')).toBe('team:s1');
    expect(loadMode('u2')).toBe('team:s2');
    expect(loadMode('u3')).toBe('solo');
  });

  it('ignores signed-out owners and garbage values', () => {
    saveMode(null, teamMode('s1'));
    expect(loadMode(null)).toBe('solo');
    localStorage.setItem('team.mode.v1.owner.u1', 'team:');
    expect(loadMode('u1')).toBe('solo');
    localStorage.setItem('team.mode.v1.owner.u1', 'weird');
    expect(loadMode('u1')).toBe('solo');
  });

  it('maps a mode to its home page', () => {
    expect(modeHomePath('solo')).toBe('/cc-agent');
    expect(modeHomePath(teamMode('a b'))).toBe('/team/a%20b/inbox');
    expect(modeSpaceId(teamMode('s1'))).toBe('s1');
    expect(modeSpaceId('solo')).toBeNull();
  });
});
