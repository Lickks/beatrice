// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }), initReactI18next: { type: '3rdParty', init: () => {} } }));

import { PinnedList, type TeamPinItem } from '../PinnedNav';

const pin = (over: Partial<TeamPinItem>): TeamPinItem => ({ id: 'p', item_type: 'issue', item_id: 'i', title: 'T', ...over });

describe('置顶任务的未读圆点', () => {
  it('shows a dot only on pinned issues that are unread', () => {
    render(
      <MemoryRouter>
        <PinnedList
          spaceId="s1"
          pins={[pin({ id: 'a', item_id: 'a', title: 'A', unread: true }), pin({ id: 'b', item_id: 'b', title: 'B', unread: false }), pin({ id: 'c', item_id: 'c', title: 'C' })]}
          onReorder={() => {}}
          onUnpin={() => {}}
        />
      </MemoryRouter>,
    );
    expect(screen.getAllByTestId('pin-unread-dot')).toHaveLength(1);
    expect(screen.getByRole('img', { name: 'nav.unread' })).toBeTruthy();
    expect(screen.getByText('A')).toBeTruthy();
  });

  it('点开后圆点随已读状态消失（列表跟着刷新，不靠整页刷新）', () => {
    const list = (unread: boolean) => (
      <MemoryRouter>
        <PinnedList spaceId="s1" pins={[pin({ id: 'a', item_id: 'a', title: 'A', unread })]} onReorder={() => {}} onUnpin={() => {}} />
      </MemoryRouter>
    );
    const view = render(list(true));
    expect(screen.getAllByTestId('pin-unread-dot')).toHaveLength(1);
    fireEvent.click(screen.getByText('A'));
    view.rerender(list(false));
    expect(screen.queryByTestId('pin-unread-dot')).toBeNull();
  });
});
