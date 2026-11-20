// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SoloQuickChat } from '../SoloQuickChat';

const attention = vi.hoisted(() => ({ snapshot: new Map<string, 'done' | 'error'>() }));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ dataOwnerId: 'testing-owner' }) }));
vi.mock('@/components/sidebar/SidebarQuotaEntry', () => ({ SidebarQuotaEntry: () => <span>Quota</span> }));
vi.mock('@/features/cc-agent/NewMakerDraftRoute', () => ({
  NewMakerDraftRoute: ({ onSessionCreated }: { onSessionCreated: (id: string) => void }) =>
    <button onClick={() => onSessionCreated('new-chat')}>Send first message</button>,
}));
vi.mock('@/features/cc-agent/CCAgentSessionView', () => ({
  CCAgentSessionView: ({ sessionIdProp, hideUsage }: { sessionIdProp: string; hideUsage?: boolean }) =>
    <span data-hide-usage={hideUsage}>Chat {sessionIdProp}</span>,
}));
vi.mock('@/features/team/useTeamShortcut', () => ({ shortcutLayerOpen: () => false }));
vi.mock('@/hooks/useSessionRunningStatus', () => ({ useRunningSessionIds: () => new Set(['running-chat']) }));
vi.mock('@/lib/sessionAttentionStore', () => ({
  clearSessionAttention: vi.fn(),
  useSessionAttentionKinds: () => attention.snapshot,
}));
vi.mock('@/lib/orcaSessionIdentity', () => ({
  isOrcaWorkerSession: () => false,
  resolveSessionRoute: async (id: string) => '/cc-agent/' + id,
}));
vi.mock('@/hooks/useCCSessions', () => ({
  useCCSessions: () => ({ sessions: [
    { id: 'new-chat', title: 'First chat', status: 'active', agentKind: 'codex', updatedAt: '2026-11-19T00:00:00Z' },
    { id: 'running-chat', title: 'Running chat', status: 'active' },
    { id: 'unread-chat', title: 'Unread chat', status: 'active' },
    { id: 'error-chat', title: 'Error chat', status: 'active' },
    { id: 'archived-chat', title: 'Archived chat', status: 'archived' },
  ] }),
}));

function CurrentPage() {
  return <span>{useLocation().pathname}</span>;
}

beforeEach(() => {
  localStorage.clear();
  attention.snapshot = new Map([['unread-chat', 'done'], ['error-chat', 'error']]);
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
});

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.unstubAllGlobals();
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
    expect(screen.getByText('Chat new-chat').getAttribute('data-hide-usage')).toBe('true');
    expect(screen.getByText('/cc-agent/scheduled')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'quickChat.minimize' }));
    expect(screen.queryByTestId('solo-quick-chat-panel')).toBeNull();
    fireEvent.keyDown(footer.getByRole('button', { name: 'quickChat.more' }), { key: 'Enter' });
    fireEvent.click(screen.getByRole('menuitem', { name: /First chat/ }));
    expect(screen.getByText('Chat new-chat')).toBeTruthy();
    expect(footer.queryByRole('button', { name: 'quickChat.recent' })).toBeNull();
    fireEvent.keyDown(screen.getByRole('button', { name: 'dock.history' }), { key: 'Enter' });
    expect(screen.getByRole('menuitem', { name: /First chat/ }).getAttribute('aria-current')).toBe('true');
    expect(screen.queryByRole('menuitem', { name: 'Archived chat' })).toBeNull();
  });

  it('keeps the draft open when the current page appears in history', () => {
    render(<MemoryRouter initialEntries={['/cc-agent/new-chat']}><SoloQuickChat narrow={false} /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'quickChat.ask' }));
    const panel = screen.getByTestId('solo-quick-chat-panel');
    fireEvent.keyDown(within(panel).getByRole('button', { name: 'dock.history' }), { key: 'Enter' });
    const current = screen.getByRole('menuitem', { name: /First chat/ });
    expect(current.getAttribute('aria-disabled')).toBe('true');
    expect(current.textContent).toContain('quickChat.currentPage');
    fireEvent.click(current);
    expect(panel.classList.contains('hidden')).toBe(false);
    expect(within(panel).getByText('Send first message')).toBeTruthy();
  });

  it('switches conversations from the floating header and exposes the shared resize controls', () => {
    render(<MemoryRouter><SoloQuickChat narrow={false} /></MemoryRouter>);
    fireEvent.click(within(screen.getByTestId('quick-chat-bar')).getByRole('button', { name: 'quickChat.ask' }));
    const panel = screen.getByTestId('solo-quick-chat-panel');
    const controls = within(panel);
    expect(panel.querySelector('[data-floating-chat-resize="corner"]')).toBeTruthy();
    fireEvent.click(controls.getByRole('button', { name: 'floating.expand' }));
    expect(controls.getByRole('button', { name: 'floating.restore' })).toBeTruthy();
    fireEvent.click(controls.getByRole('button', { name: 'floating.restore' }));
    fireEvent.keyDown(controls.getByRole('button', { name: 'dock.history' }), { key: 'Enter' });
    fireEvent.click(screen.getByRole('menuitem', { name: /First chat/ }));
    expect(controls.getByText('Chat new-chat')).toBeTruthy();
    fireEvent.click(controls.getByRole('button', { name: 'window.newChat' }));
    expect(controls.getByRole('button', { name: 'Send first message' })).toBeTruthy();
  });

  it('clears the error unread dot once seen and can close the tab while leaving it in history', () => {
    render(<MemoryRouter><SoloQuickChat narrow={false} /></MemoryRouter>);
    const footer = within(screen.getByTestId('quick-chat-bar'));
    const errorTab = footer.getByRole('button', { name: 'Error chat' });
    expect(errorTab.querySelector('[data-quick-chat-unread]')).not.toBeNull();
    fireEvent.click(errorTab);
    expect(errorTab.querySelector('[data-quick-chat-unread]')).toBeNull();
    fireEvent.click(footer.getByRole('button', { name: 'quickChat.closeTab' }));
    expect(footer.queryByRole('button', { name: 'Error chat' })).toBeNull();
    fireEvent.click(footer.getByRole('button', { name: 'quickChat.ask' }));
    fireEvent.keyDown(screen.getByRole('button', { name: 'dock.history' }), { key: 'Enter' });
    expect(screen.getByRole('menuitem', { name: 'Error chat' })).toBeTruthy();
  });

  it('keeps an already read error dimmed when attention loads after the bar', () => {
    const view = () => <MemoryRouter><SoloQuickChat narrow={false} /></MemoryRouter>;
    const first = render(view());
    fireEvent.click(screen.getByRole('button', { name: 'Error chat' }));
    first.unmount();

    attention.snapshot = new Map();
    const second = render(view());
    attention.snapshot = new Map([['error-chat', 'error']]);
    second.rerender(view());
    const tab = screen.getByRole('button', { name: 'Error chat' });
    expect(tab.querySelector('[data-quick-chat-unread]')).toBeNull();

    attention.snapshot = new Map();
    second.rerender(view());
    attention.snapshot = new Map([['error-chat', 'error']]);
    second.rerender(view());
    expect(screen.getByRole('button', { name: 'Error chat' }).querySelector('[data-quick-chat-unread]')).not.toBeNull();
  });

  it('uses the floating button in narrow windows', () => {
    render(<MemoryRouter><SoloQuickChat narrow /></MemoryRouter>);
    expect(screen.queryByTestId('quick-chat-bar')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'quickChat.ask' }));
    expect(screen.getByTestId('solo-quick-chat-panel')).toBeTruthy();
  });
});
