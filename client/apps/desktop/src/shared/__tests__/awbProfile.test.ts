import { describe, expect, it } from 'vitest';
import {
  parseAwbWorkdirParts,
  parseSshProjectWorkingDir,
  reconstructSshProjectWorkingDir,
  sshProjectBasename,
  sshProjectDisplayName,
  sshScratchWorkspaceName,
  type AwbPublicSnapshot,
} from '../awbProfile';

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

  it('rebuilds ssh:// cwd from a host id and a bare remote path', () => {
    expect(parseSshProjectWorkingDir('ssh://测试服务器/home/dev')).toEqual({
      host: '测试服务器',
      dir: '/home/dev',
    });
    expect(reconstructSshProjectWorkingDir('/home/dev', '测试服务器')).toBe(
      'ssh://测试服务器/home/dev',
    );
    expect(reconstructSshProjectWorkingDir('ssh://测试服务器/home/dev/', '测试服务器')).toBe(
      'ssh://测试服务器/home/dev',
    );
    expect(reconstructSshProjectWorkingDir('awb://demo', 'awb')).toBeNull();
    expect(reconstructSshProjectWorkingDir('/home/dev', 'awb')).toBeNull();
    expect(reconstructSshProjectWorkingDir('/home/dev', 'host-a', 'device-1')).toBeNull();
    expect(sshScratchWorkspaceName('ssh://测试服务器/home/dev')).toMatch(/^ssh-/);
    expect(parseSshProjectWorkingDir('awb://demo')).toBeNull();
    expect(parseSshProjectWorkingDir('ssh://web-1/srv/app')).toEqual({
      host: 'web-1',
      dir: '/srv/app',
    });
  });

  it('defaults an SSH project label to the last path segment', () => {
    expect(sshProjectBasename('/home/dev/epm-platform')).toBe('epm-platform');
    expect(sshProjectBasename('/home/dev/epm-platform/')).toBe('epm-platform');
    expect(sshProjectBasename('/')).toBe('/');
    expect(sshProjectDisplayName('/home/dev/app', '/home/dev/app')).toBe('app');
    expect(sshProjectDisplayName('生产部署', '/home/dev/app')).toBe('生产部署');
  });
});
