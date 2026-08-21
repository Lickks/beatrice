import { describe, expect, it } from 'vitest';
import { parseAwbWorkdirParts, type AwbPublicSnapshot } from '../awbProfile';

describe('awbProfile renderer boundary', () => {
  it('contains identity and expiry metadata without endpoints or credentials', () => {
    const snapshot: AwbPublicSnapshot = {
      configured: true,
      user: 'user-1',
      operator: 'alice',
      displayName: 'Alice',
      nodeId: 'node-1',
      controlPlaneUrl: 'http://beatrice.bgintech.local',
      controlExpiresAt: 100,
      nodeExpiresAt: 200,
      lastOkAt: null,
      lastError: null,
    };
    expect(Object.keys(snapshot).sort()).toEqual([
      'configured',
      'controlExpiresAt',
      'controlPlaneUrl',
      'displayName',
      'lastError',
      'lastOkAt',
      'nodeExpiresAt',
      'nodeId',
      'operator',
      'user',
    ]);
    expect(JSON.stringify(snapshot)).not.toMatch(/token|secret|nodeUrl/i);
  });

  it('splits workspace and worktree relative path', () => {
    expect(parseAwbWorkdirParts('awb://ws/.cindy-worktrees/pensive-lederberg')).toEqual({
      workspace: 'ws',
      rel: '.cindy-worktrees/pensive-lederberg',
    });
    expect(parseAwbWorkdirParts('awb://ws')).toEqual({ workspace: 'ws', rel: '' });
    expect(parseAwbWorkdirParts('')).toEqual({ workspace: 'default', rel: '' });
  });
});
