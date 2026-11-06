// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn() }));

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }) }));
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), teamApi: api }));

import { InboxGoalActions } from '../inbox/InboxGoalActions';
import type { InboxItem } from '../inbox/inboxModel';

const item = (type: string, details: Record<string, unknown> = {}): InboxItem =>
  ({ id: 'n1', type, issue_id: null, goal_id: 'g1', details: { goal_id: 'g1', ...details } }) as unknown as InboxItem;

describe('InboxGoalActions', () => {
  beforeEach(() => api.post.mockResolvedValue({}));
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it.each(['question', 'escalated'])('a %s pause is answered with a message', async (reason) => {
    render(<InboxGoalActions item={item('goal_paused', { reason })} spaceId="s1" />);
    expect(screen.queryByText('pause.resume')).toBeNull();
    fireEvent.change(screen.getByLabelText('actions.replyPlaceholder'), { target: { value: 'fix CI first' } });
    fireEvent.click(screen.getByRole('button', { name: 'actions.reply' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/goals/g1/comments', { content: 'fix CI first' }));
  });

  it('other pauses are resumed', async () => {
    render(<InboxGoalActions item={item('goal_paused', { reason: 'budget' })} spaceId="s1" />);
    expect(screen.queryByLabelText('actions.replyPlaceholder')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'pause.resume' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/goals/g1/resume', {}));
  });

  it('confirms a proposed verifier and accepts a verified goal', async () => {
    const { unmount } = render(<InboxGoalActions item={item('goal_verifier_proposed')} spaceId="s1" />);
    fireEvent.click(screen.getByRole('button', { name: 'actions.confirmVerifier' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/goals/g1/confirm-verifier'));
    unmount();
    render(<InboxGoalActions item={item('goal_verified')} spaceId="s1" />);
    fireEvent.click(screen.getByRole('button', { name: 'actions.achieve' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/goals/g1/achieve'));
  });

  it('informational goal notifications have no inline action', () => {
    for (const type of ['goal_digest', 'goal_decision', 'goal_budget_warning', 'goal_achieved']) {
      const { container, unmount } = render(<InboxGoalActions item={item(type)} spaceId="s1" />);
      expect(container.textContent).toBe('');
      unmount();
    }
  });
});
