// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import { teamApi } from '../../api';
import { teamQueryClient } from '../../query/client';
import { PersonalImWakeupForm } from '../PersonalImWakeupForm';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('../../api', () => ({
  teamApi: {
    get: vi.fn(async () => [{ id: 'space-1', name: '演示空间' }]),
    post: vi.fn(async () => ({ id: 'followup-1' })),
  },
  decodeTeamError: (error: Error) => error,
}));

beforeEach(() => {
  teamQueryClient.clear();
  vi.clearAllMocks();
});

it('submits a condition for the selected team space from the personal IM conversation', async () => {
  const onCreated = vi.fn();
  render(<PersonalImWakeupForm endpoint="/team/v1/me/im/runtime/chat/followups"
    onClose={vi.fn()} onCreated={onCreated} />);

  fireEvent.change(screen.getByLabelText('condition'), { target: { value: 'issue' } });
  await screen.findByRole('option', { name: '演示空间' });
  fireEvent.change(screen.getByLabelText('space'), { target: { value: 'space-1' } });
  fireEvent.change(screen.getByLabelText('issueNumber'), { target: { value: 'DEMO-42' } });
  fireEvent.change(screen.getByLabelText('instruction'), { target: { value: '进入验收时告诉我' } });
  fireEvent.click(screen.getByRole('button', { name: 'create' }));

  await waitFor(() => expect(onCreated).toHaveBeenCalledOnce());
  expect(teamApi.post).toHaveBeenCalledWith('/team/v1/me/im/runtime/chat/followups', {
    text: '进入验收时告诉我',
    space: 'space-1',
    condition: { type: 'issue', issue_id: 'DEMO-42', state: 'in_review' },
  });
});
