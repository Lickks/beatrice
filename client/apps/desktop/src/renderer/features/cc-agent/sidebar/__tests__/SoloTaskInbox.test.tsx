// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import { SoloTaskInbox } from '../SoloTaskInbox';

vi.mock('../SessionEntryList', () => ({
  SessionEntryRows: ({ entries }: { entries: { session: Session }[] }) => (
    <span>{entries[0].session.title}</span>
  ),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

afterEach(cleanup);

it('keeps the hovered mark-read action on its task while a second task finishes', () => {
  const onMarkRead = vi.fn();
  const row = (id: string, updatedAt: string) => ({ id, title: id, status: 'active', updatedAt }) as Session;
  const props = {
    owner: 'test',
    sessions: [row('A', '2026-11-23'), row('B', '2026-11-24')],
    awaitingIds: new Set<string>(),
    followingIds: new Set<string>(),
    runningSessionIds: new Set(['B']),
    notifications: new Set(['A']),
    onMarkRead,
  } as ComponentProps<typeof SoloTaskInbox>;
  const findMarkRead = () =>
    screen.getAllByRole('button', { name: 'ccAgent.sidebar.soloInbox.markRead' })[0];
  const { rerender } = render(<SoloTaskInbox {...props} />);
  const original = findMarkRead();
  fireEvent.pointerOver(original, { pointerType: 'mouse' });

  rerender(<SoloTaskInbox {...props}
    runningSessionIds={new Set()}
    notifications={new Set(['A', 'B'])}
  />);
  expect(findMarkRead()).toBe(original);
  fireEvent.click(findMarkRead());
  expect(onMarkRead).toHaveBeenCalledWith('A');
  expect(findMarkRead()).not.toBe(original);
});
