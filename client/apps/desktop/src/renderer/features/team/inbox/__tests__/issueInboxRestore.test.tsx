// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(async () => ({})) }));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: api }));
vi.mock('@/lib/toast', () => ({ toast }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }) }));
vi.mock('../../query/client', async () => {
  const { QueryClient } = await import('@tanstack/react-query');
  return { teamQueryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }) };
});

import { IssueInboxRestoreButton } from '../IssueInboxRestoreButton';

afterEach(() => {
  cleanup();
  api.get.mockReset();
  api.post.mockClear();
});

describe('IssueInboxRestoreButton', () => {
  it('shows when the issue has an archived notification and unarchives it', async () => {
    api.get.mockResolvedValue({ items: [{ id: 'n1', archived: true, issue_id: 'i1' }], next_cursor: null, has_more: false });
    render(<IssueInboxRestoreButton spaceId="s1" issueId="i1" />);
    const button = await screen.findByRole('button', { name: 'detail.restoreToInbox' });
    expect(api.get).toHaveBeenCalledWith('/team/v1/spaces/s1/inbox/archived/page?group_id=i1');
    fireEvent.click(button);
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/inbox/n1/unarchive'));
    expect(toast.success).toHaveBeenCalledWith('detail.restoredToInbox');
  });

  it('stays hidden when nothing of this issue is archived', async () => {
    api.get.mockResolvedValue({ items: [], next_cursor: null, has_more: false });
    render(<IssueInboxRestoreButton spaceId="s1" issueId="i2" />);
    await waitFor(() => expect(api.get).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: 'detail.restoreToInbox' })).toBeNull();
  });
});
