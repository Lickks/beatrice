import { describe, expect, it } from 'vitest';

import {
  isAwbForeignUserWorkspace,
  isAwbWorkspacePath,
  parseAwbWorkspaceListResult,
  toAwbWorkspaceProjectOptions,
} from '../useAwbWorkspaceProjects';

describe('parseAwbWorkspaceListResult', () => {
  it('parses { result: { workspaces } } from awb.rpc envelope', () => {
    expect(
      parseAwbWorkspaceListResult({
        result: {
          workspaces: [
            { name: 'zeta' },
            { name: 'default' },
            { name: 'agentim-recon-3' },
            { name: '  ' },
            { name: 'default' },
            null,
          ],
        },
      }),
    ).toEqual(['default', 'agentim-recon-3', 'zeta']);
  });

  it('parses bare { workspaces } body', () => {
    expect(
      parseAwbWorkspaceListResult({
        workspaces: [{ name: 'alpha' }, { name: 'beta' }],
      }),
    ).toEqual(['alpha', 'beta']);
  });

  it('returns empty for malformed payloads', () => {
    expect(parseAwbWorkspaceListResult(null)).toEqual([]);
    expect(parseAwbWorkspaceListResult({})).toEqual([]);
    expect(parseAwbWorkspaceListResult({ result: {} })).toEqual([]);
  });
});

describe('toAwbWorkspaceProjectOptions', () => {
  it('maps names to awb:// paths with stable keys', () => {
    expect(toAwbWorkspaceProjectOptions(['default', 'agentim-recon-3'])).toEqual([
      {
        key: 'awb:default',
        path: 'awb://default',
        name: 'default',
        description: 'awb://default',
        awbWorkspace: true,
      },
      {
        key: 'awb:agentim-recon-3',
        path: 'awb://agentim-recon-3',
        name: 'agentim-recon-3',
        description: 'awb://agentim-recon-3',
        awbWorkspace: true,
      },
    ]);
  });
});

describe('isAwbForeignUserWorkspace', () => {
  const listed = ['default', 'agentim-recon-3'];

  it('locks a missing user project after the list is ready', () => {
    expect(
      isAwbForeignUserWorkspace({
        workingDir: 'awb://old-alice-project',
        sessionSource: 'desktop',
        listedNames: listed,
        listStatus: 'ready',
      }),
    ).toBe(true);
  });

  it('does not lock learn or review sessions', () => {
    expect(
      isAwbForeignUserWorkspace({
        workingDir: 'awb://learn-a1b2c3d4e5f6',
        sessionSource: 'learn',
        listedNames: listed,
        listStatus: 'ready',
      }),
    ).toBe(false);
    expect(
      isAwbForeignUserWorkspace({
        workingDir: 'awb://demo',
        sessionSource: 'review',
        listedNames: listed,
        listStatus: 'ready',
      }),
    ).toBe(false);
  });

  it('does not lock learn-* even if source is missing from the row', () => {
    expect(
      isAwbForeignUserWorkspace({
        workingDir: 'awb://learn-a1b2c3d4e5f6',
        listedNames: listed,
        listStatus: 'ready',
      }),
    ).toBe(false);
  });

  it('waits until the workspace list is ready', () => {
    expect(
      isAwbForeignUserWorkspace({
        workingDir: 'awb://old-alice-project',
        listedNames: [],
        listStatus: 'loading',
      }),
    ).toBe(false);
  });
});

describe('isAwbWorkspacePath', () => {
  it('detects awb:// logical workdirs only', () => {
    expect(isAwbWorkspacePath('awb://default')).toBe(true);
    expect(isAwbWorkspacePath('awb://agentim-recon-3')).toBe(true);
    expect(isAwbWorkspacePath('/Users/foo/proj')).toBe(false);
    expect(isAwbWorkspacePath(null)).toBe(false);
    expect(isAwbWorkspacePath('')).toBe(false);
  });
});
