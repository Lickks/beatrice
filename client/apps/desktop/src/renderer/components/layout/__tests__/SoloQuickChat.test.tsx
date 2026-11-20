// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SoloQuickChat } from '../SoloQuickChat';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ dataOwnerId: 'testing-owner' }) }));
vi.mock('@/components/sidebar/SidebarQuotaEntry', () => ({ SidebarQuotaEntry: () => <span>Quota</span> }));
vi.mock('@/features/cc-agent/NewMakerDraftRoute', () => ({
  NewMakerDraftRoute: ({ onSessionCreated }: { onSessionCreated: (id: string) => void }) =>
    <button onClick={() => onSessionCreated('new-chat')}>Send first message</button>,
}));
vi.mock('@/features/cc-agent/CCAgentSessionView', () => ({
  CCAgentSessionView: ({ sessionIdProp }: { sessionIdProp: string }) => <span>Chat {sessionIdProp}</span>,
}));
vi.mock('@/features/team/useTeamShortcut', () => ({ shortcutLayerOpen: () => false }));
vi.mock('@/hooks/useSessionRunningStatus', () => ({ useRunningSessionIds: () => new Set(['running-chat']) }));
vi.mock('@/lib/sessionAttentionStore', () => ({
  clearSessionAttention: vi.fn(),
  useSessionAttentionSnapshot: () => new Set(['unread-chat']),
}));
vi.mock('@/lib/orcaSessionIdentity', () => ({
  isOrcaWorkerSession: () => false,
  resolveSessionRoute: async (id: string) => '/cc-agent/' + id,
}));
vi.mock('@/hooks/useCCSessions', () => ({
  useCCSessions: () => ({ sessions: [
    { id: 'new-chat', title: 'First chat', status: 'active' },
    { id: 'running-chat', title: 'Running chat', status: 'active' },
    { id: 'unread-chat', title: 'Unread chat', status: 'active' },
    { id: 'archived-chat', title: 'Archived chat', status: 'archived' },
  ] }),
}));

function CurrentPage() {
  return <span>{useLocation().pathname}</span>;
}

afterEach(() => {
  cleanup();
  sessionStorage.clear();
});

describe('Solo quick chat', () => {
  it('starts a session over the current page, then lets the user return to it from the bar', () => {
    render(<MemoryRouter initialEntries={['/cc-agent/scheduled']}>
      <CurrentPage />
      <SoloQuickChat narrow={false} />
    </MemoryRouter>);
    const footer = within(screen.getByTestId('quick-chat-bar'));
    expect(footer.getByText('Quota')).toBeTruthy();
    expect(footer.getByRole('button', { name: 'Running chat' })).toBeTruthy();
    expect(footer.getByRole('button', { name: 'Unread chat' })).toBeTruthy();
    fireEvent.click(footer.getByRole('button', { name: 'quickChat.ask' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send first message' }));
    expect(screen.getByText('Chat new-chat')).toBeTruthy();
    expect(screen.getByText('/cc-agent/scheduled')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'quickChat.minimize' }));
    expect(screen.queryByTestId('solo-quick-chat-panel')).toBeNull();
    fireEvent.click(footer.getByRole('button', { name: 'First chat' }));
    expect(screen.getByText('Chat new-chat')).toBeTruthy();
    fireEvent.keyDown(footer.getByRole('button', { name: 'quickChat.recent' }), { key: 'Enter' });
    expect(screen.getByRole('menuitem', { name: 'First chat' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: 'Archived chat' })).toBeNull();
  });

  it('uses the floating button in narrow windows', () => {
    render(<MemoryRouter><SoloQuickChat narrow /></MemoryRouter>);
    expect(screen.queryByTestId('quick-chat-bar')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'quickChat.ask' }));
    expect(screen.getByTestId('solo-quick-chat-panel')).toBeTruthy();
  });
});
