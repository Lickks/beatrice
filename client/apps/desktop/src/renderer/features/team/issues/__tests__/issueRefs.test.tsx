// @vitest-environment jsdom
import { render, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('../../useTeamMe', () => ({ useTeamMe: () => ({ id: 'u-alice', username: 'alice', display_name: 'alice' }) }));

const get = vi.fn();
vi.mock('../../api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api')>()),
  teamApi: { get: (...a: unknown[]) => get(...a) },
}));

import { SpaceCatalogProvider } from '../catalog';
import { findIssueIdentifiers, linkIssueIdentifiers, resetIssueRefCacheForTest } from '../issueRefs';
import { TeamMarkdown } from '../mentions';

const ids = (t: string) => findIssueIdentifiers(t).map((c) => c.identifier);

describe('findIssueIdentifiers', () => {
  it('finds bare identifiers, including at a sentence end', () => {
    expect(ids('见 ABC-12，还有 XY2-7. 以及(ABC-3)')).toEqual(['ABC-12', 'XY2-7', 'ABC-3']);
  });

  it('skips code fences, inline code, links, urls, filenames and paths', () => {
    expect(ids('```\nABC-1\n```\n`ABC-2` [ABC-3](https://x.io) https://x.io/ABC-4 ABC-5.ts FOO-6/bar foo/BAR-7 abc-8 [ABC-9](mention://issue/u1)')).toEqual([]);
    expect(ids('~~~\nABC-1\n\nABC-2')).toEqual([]);
    expect(ids('```\nABC-1\n```\nABC-2')).toEqual(['ABC-2']);
  });

  it('replaces only resolved identifiers', () => {
    expect(linkIssueIdentifiers('ABC-1 and ABC-2 and `ABC-1`', new Map([['ABC-1', 'u1']]))).toBe(
      '[ABC-1](mention://issue/u1) and ABC-2 and `ABC-1`',
    );
  });
});

describe('TeamMarkdown bare identifiers', () => {
  beforeEach(() => {
    get.mockReset();
    resetIssueRefCacheForTest();
  });

  const view = (content: string) =>
    render(
      <MemoryRouter initialEntries={['/team/s1/issues']}>
        <Routes>
          <Route path="/team/:spaceId/*" element={<SpaceCatalogProvider><TeamMarkdown content={content} /></SpaceCatalogProvider>} />
        </Routes>
      </MemoryRouter>,
    );

  it('turns a resolvable identifier into an issue chip and caches the lookup', async () => {
    get.mockImplementation(async (path: string) => {
      if (path.includes('/spaces/s1/issues?q=')) return { issues: [{ id: 'u1', identifier: 'ABC-12' }] };
      return { id: 'u1', identifier: 'ABC-12', title: 'T', status: 'todo' };
    });
    const first = view('见 ABC-12 和 ABC-99');
    await waitFor(() => expect(document.querySelector('[data-mention="issue"]')).toBeTruthy());
    expect(document.body.textContent).toContain('ABC-99');
    expect(document.querySelectorAll('[data-mention="issue"]').length).toBe(1);
    first.unmount();
    const lookups = () => get.mock.calls.filter(([p]) => String(p).includes('/issues?q=')).length;
    const before = lookups();
    view('又见 ABC-12');
    await waitFor(() => expect(document.querySelector('[data-mention="issue"]')).toBeTruthy());
    expect(lookups()).toBe(before);
  });
});
