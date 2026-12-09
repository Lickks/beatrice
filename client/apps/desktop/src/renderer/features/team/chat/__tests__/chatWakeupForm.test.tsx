// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import { teamApi } from '../../api';
import { teamQueryClient } from '../../query/client';
import { ChatWakeupForm } from '../ChatWakeupForm';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/components/ui/select', () => ({
  SelectField: ({ ariaLabel, onValueChange, options, value }: {
    ariaLabel: string;
    onValueChange: (value: string) => void;
    options: { value: string; label: string }[];
    value: string;
  }) => <select aria-label={ariaLabel} value={value} onChange={e => onValueChange(e.currentTarget.value)}>
    <option value="" />
    {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
  </select>,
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

it.each([
  { personalIm: true, endpoint: '/team/v1/me/im/runtime/chat/followups' },
  { personalIm: false, endpoint: '/team/v1/chats/chat/wakeups' },
])('submits the same status rule from either conversation ($endpoint)', async ({ personalIm, endpoint }) => {
  const onCreated = vi.fn();
  render(<ChatWakeupForm endpoint={endpoint} personalIm={personalIm} onClose={vi.fn()} onCreated={onCreated} />);

  fireEvent.change(screen.getByLabelText('condition'), { target: { value: 'issue' } });
  if (personalIm) {
    await screen.findByRole('option', { name: '演示空间' });
    fireEvent.change(screen.getByLabelText('space'), { target: { value: 'space-1' } });
  } else {
    expect(screen.queryByLabelText('space')).toBeNull();
    expect(teamApi.get).not.toHaveBeenCalled();
  }
  expect((screen.getByRole('button', { name: 'create' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('issueNumber'), { target: { value: 'DEMO-42' } });
  const text = '再次进入验收时告诉我';
  fireEvent.change(screen.getByLabelText('instruction'), { target: { value: text } });
  fireEvent.click(screen.getByRole('button', { name: 'create' }));

  await waitFor(() => expect(onCreated).toHaveBeenCalledOnce());
  expect(teamApi.post).toHaveBeenCalledWith(endpoint, {
    ...(personalIm ? { text, run_prompt: true, space: 'space-1' } : { title: text, instruction: text }),
    condition: { type: 'issue', issue_id: 'DEMO-42', state: 'in_review', next_transition: true },
  });
});
