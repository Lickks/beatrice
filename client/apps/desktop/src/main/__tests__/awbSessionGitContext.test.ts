import { beforeEach, describe, expect, it, vi } from 'vitest';

const { rpcMock } = vi.hoisted(() => ({
  rpcMock: vi.fn(),
}));

vi.mock('../awb/httpClient', () => ({
  AwbHttpClient: class {
    rpc = rpcMock;
  },
  AwbHttpError: class AwbHttpError extends Error {
    code: string;
    constructor(message: string, code = 'unknown') {
      super(message);
      this.code = code;
    }
  },
}));

vi.mock('../awb/store', () => ({
  readAwbSessionCredentials: () => ({
    serverUrl: 'http://127.0.0.1:8788',
    accessToken: 'tok',
    operator: 'bob',
    displayName: 'Bob',
  }),
}));

import { awbSessionGitContext } from '../awb/worktree';

describe('awbSessionGitContext', () => {
  beforeEach(() => {
    rpcMock.mockReset();
  });

  it('maps a Server branch detect onto a trusted remote HEAD', async () => {
    rpcMock.mockResolvedValue({
      is_git_repo: true,
      is_inside_worktree: false,
      git_installed: true,
      current_branch: 'main',
      repo_root: '/data/operators/bob/workspaces/SQL-Reconciliation-Agent',
    });

    await expect(awbSessionGitContext('awb://SQL-Reconciliation-Agent')).resolves.toEqual({
      workdir: 'awb://SQL-Reconciliation-Agent',
      head: { kind: 'branch', branch: 'main', shortSha: null },
      source: 'remote',
    });
    expect(rpcMock).toHaveBeenCalledWith('worktree_detect', {
      workspace: 'SQL-Reconciliation-Agent',
    });
  });

  it('keeps the logical workdir when the workspace is not a git repo', async () => {
    rpcMock.mockResolvedValue({
      is_git_repo: false,
      git_installed: true,
    });

    await expect(awbSessionGitContext('awb://plain')).resolves.toEqual({
      workdir: 'awb://plain',
      head: null,
      source: 'remote',
    });
  });

  it('fails closed when the detect RPC throws', async () => {
    rpcMock.mockRejectedValue(new Error('offline'));
    await expect(awbSessionGitContext('awb://SQL-Reconciliation-Agent')).resolves.toEqual({
      workdir: null,
      head: null,
      source: null,
    });
  });
});
