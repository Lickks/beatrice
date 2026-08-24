// @vitest-environment jsdom

/**
 * A directory added in settings has no sessions yet. Sidebar projects are
 * derived from sessions, so without an explicit injection such a project is
 * invisible — which reads as "adding it did nothing".
 *
 * Injection is opt-in: conversation search must not surface a project that has
 * no conversations to match.
 */

import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  sshProjects: [
    {
      host: 'web-1',
      hostLabel: 'deploy@10.0.0.1',
      dir: '/srv/app',
      name: '生产部署',
      workingDir: 'ssh://web-1/srv/app',
    },
  ],
}));

vi.mock('@/hooks/useAwbSshProjects', () => ({
  useAwbSshProjects: () => mocks.sshProjects,
  refreshAwbSshProjects: vi.fn(),
}));
vi.mock('@/hooks/useRemoteSshHosts', () => ({ useRemoteSshHosts: () => [] }));

import { useProjectGroups } from '../useProjectGroups';

describe('useProjectGroups — SSH projects without sessions', () => {
  it('is left out by default, so search results stay conversation-only', () => {
    const { result } = renderHook(() => useProjectGroups([], undefined));
    expect(result.current.projects).toHaveLength(0);
  });

  it('appears when the sidebar asks for it', () => {
    const { result } = renderHook(() => useProjectGroups([], undefined, false, true));

    expect(result.current.projects).toHaveLength(1);
    const project = result.current.projects[0];
    expect(project.workingDir).toBe('ssh://web-1/srv/app');
    expect(project.displayName).toBe('生产部署');
    expect(project.sessions).toEqual([]);
    expect(project.remoteMachineIdentity?.displayLabel).toBe('deploy@10.0.0.1');
  });

  it('sorts to the bottom rather than to a random position', () => {
    const { result } = renderHook(() => useProjectGroups([], undefined, false, true));
    // No activity yet, so the sort key must still be a usable value.
    expect(result.current.projects[0].latestActivityAt).toBe('');
  });
});
