// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), del: vi.fn() }));
const confirm = vi.hoisted(() => vi.fn(async () => true));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }),
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'awb:alice' } }) }));
vi.mock('../useTeamMe', () => ({ useTeamMe: () => ({ id: 'u-alice', username: 'alice', display_name: 'alice' }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm }) }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../events', () => ({ useTeamEvents: () => {} }));
vi.mock('../nav', () => ({ useTeamSpaceId: () => 's1' }));
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), teamApi: api }));

import { TeamApiError } from '../api';
import { CreateSpaceDialog } from '../pages/CreateSpaceDialog';
import { GeneralSettings } from '../pages/settings/GeneralSettings';
import { MembersSettings } from '../pages/settings/MembersSettings';
import { nameToSlug, normalizePrefix, prefixFromSlug } from '../spaces/spaceForm';

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const SPACE = {
  id: 's1', name: 'Chip', slug: 'chip', description: '', context: '', icon: '', issue_prefix: 'CHIP', settings: {},
};
const member = (username: string, role: string) => ({
  space_id: 's1', user_id: `u-${username}`, username, display_name: username.toUpperCase(), role, kind: 'human',
  created_at: '2026-10-01T00:00:00Z',
});

function serve(role: string, members = [member('alice', role)], candidates: unknown[] = []) {
  api.get.mockImplementation(async (path: string) => {
    if (path === '/team/v1/spaces/s1') return { ...SPACE, role };
    if (path === '/team/v1/spaces/s1/members') return members;
    if (path.startsWith('/team/v1/spaces/s1/candidates')) return candidates;
    throw new Error(`unexpected ${path}`);
  });
}

function openMenu(name: string) {
  const trigger = screen.getByRole('button', { name });
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' });
  if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.keyDown(trigger, { key: 'Enter' });
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  Element.prototype.scrollIntoView ??= () => {};
  for (const fn of Object.values(api)) fn.mockReset();
  confirm.mockClear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('space form rules', () => {
  it('derives slug and prefix like the server', () => {
    expect(nameToSlug('  Acme Eng!! 2 ')).toBe('acme-eng-2');
    expect(nameToSlug('芯片组')).toBe('');
    expect(prefixFromSlug('front-end')).toBe('FRON');
    expect(normalizePrefix('ab-c123456789x')).toBe('ABC1234567');
  });
});

describe('CreateSpaceDialog', () => {
  it('fills slug and prefix from the name and creates the space', async () => {
    const onCreated = vi.fn();
    api.post.mockResolvedValue({ id: 'new', name: 'Acme Eng', slug: 'acme-eng', role: 'owner' });
    render(<CreateSpaceDialog open onOpenChange={() => {}} onCreated={onCreated} />);
    fireEvent.change(screen.getByLabelText('create.name'), { target: { value: 'Acme Eng' } });
    expect(screen.getByLabelText('create.slug')).toHaveProperty('value', 'acme-eng');
    expect(screen.getByLabelText('create.prefix')).toHaveProperty('value', 'ACME');
    fireEvent.change(screen.getByLabelText('create.prefix'), { target: { value: 'ae-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'create.submit' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ id: 'new' })));
    expect(api.post).toHaveBeenCalledWith('/team/v1/spaces', { name: 'Acme Eng', slug: 'acme-eng', issue_prefix: 'AE1' });
  });

  it('shows the slug error from the server next to the URL field', async () => {
    api.post.mockRejectedValue(new TeamApiError('taken', 'team_slug_taken', 409));
    render(<CreateSpaceDialog open onOpenChange={() => {}} onCreated={() => {}} />);
    fireEvent.change(screen.getByLabelText('create.name'), { target: { value: 'Acme' } });
    fireEvent.click(screen.getByRole('button', { name: 'create.submit' }));
    expect(await screen.findByText('errors.team_slug_taken')).toBeTruthy();
  });

  it('asks to check the URL when the name has characters the URL drops, until the URL is edited', () => {
    render(<CreateSpaceDialog open onOpenChange={() => {}} onCreated={() => {}} />);
    fireEvent.change(screen.getByLabelText('create.name'), { target: { value: 'Acme' } });
    expect(screen.queryByText('create.slugNeedsReview')).toBeNull();
    fireEvent.change(screen.getByLabelText('create.name'), { target: { value: '芯片 Space' } });
    expect(screen.getByLabelText('create.slug')).toHaveProperty('value', 'space');
    expect(screen.getByText('create.slugNeedsReview')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('create.slug'), { target: { value: 'chip-space' } });
    expect(screen.queryByText('create.slugNeedsReview')).toBeNull();
  });

  it('rejects a malformed slug before submitting', () => {
    render(<CreateSpaceDialog open onOpenChange={() => {}} onCreated={() => {}} />);
    fireEvent.change(screen.getByLabelText('create.name'), { target: { value: 'Acme' } });
    fireEvent.change(screen.getByLabelText('create.slug'), { target: { value: 'bad--slug' } });
    expect(screen.getByText('errors.team_slug_invalid')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'create.submit' })).toHaveProperty('disabled', true);
  });
});

describe('GeneralSettings', () => {
  const renderIt = () => render(<MemoryRouter><GeneralSettings /></MemoryRouter>);

  it('is read-only for a member and hides delete', async () => {
    serve('member');
    renderIt();
    expect(await screen.findByText('general.readOnly')).toBeTruthy();
    expect(screen.getByLabelText('general.name')).toHaveProperty('disabled', true);
    expect(screen.queryByRole('button', { name: 'general.save' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'general.deleteButton' })).toBeNull();
    expect(screen.getByRole('button', { name: 'general.leaveButton' })).toHaveProperty('disabled', false);
  });

  it('a sole owner cannot leave; a prefix change warns and saves', async () => {
    serve('owner');
    api.patch.mockResolvedValue({});
    renderIt();
    const prefix = await screen.findByLabelText('general.prefix');
    expect(screen.getByText('general.leaveSoleOwner')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'general.leaveButton' })).toHaveProperty('disabled', true);
    fireEvent.change(prefix, { target: { value: 'new' } });
    expect(screen.getByText('general.prefixWarning')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'general.save' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith(
      '/team/v1/spaces/s1', expect.objectContaining({ issue_prefix: 'NEW', name: 'Chip' })));
  });

  it('delete asks for the name to be typed', async () => {
    serve('owner', [member('alice', 'owner'), member('bob', 'owner')]);
    api.del.mockResolvedValue({});
    renderIt();
    fireEvent.click(await screen.findByRole('button', { name: 'general.deleteButton' }));
    await waitFor(() => expect(api.del).toHaveBeenCalledWith('/team/v1/spaces/s1'));
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({
      requireTypedConfirmation: expect.objectContaining({ expected: 'Chip' }),
    }));
  });
});

describe('MembersSettings', () => {
  it('admin manages members but not owners or themselves', async () => {
    serve('admin', [member('owner1', 'owner'), member('alice', 'admin'), member('bob', 'member')]);
    api.patch.mockResolvedValue({});
    render(<MembersSettings />);
    expect(await screen.findByText('BOB')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'members.actions' })).toBeTruthy();
    // 只有 bob 那行有菜单：owner 归 owner 管，自己那行不给
    expect(screen.getAllByRole('button', { name: 'members.actions' })).toHaveLength(1);
    expect(screen.getByText('members.you')).toBeTruthy();
    openMenu('members.actions');
    const items = (await screen.findAllByRole('menuitem')).map((el) => el.textContent);
    expect(items).toEqual(['members.setRole', 'members.remove']);
    fireEvent.click(screen.getAllByRole('menuitem')[0]);
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith('/team/v1/spaces/s1/members/u-bob', { role: 'admin' }));
  });

  it('adds a searched user with the chosen role', async () => {
    serve('owner', [member('alice', 'owner')], [{ user_id: 'u-carol', username: 'carol', display_name: 'Carol' }]);
    api.post.mockResolvedValue({});
    render(<MembersSettings />);
    // 常驻的添加卡片：不用先点按钮展开
    expect(await screen.findByRole('region', { name: 'members.addTitle' })).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: 'members.add' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith(
      '/team/v1/spaces/s1/members', { user_id: 'u-carol', role: 'member' }));
  });

  it('a member sees the roster read-only', async () => {
    serve('member', [member('owner1', 'owner'), member('alice', 'member')]);
    render(<MembersSettings />);
    expect(await screen.findByText('members.readOnly')).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'members.addTitle' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'members.actions' })).toBeNull();
  });
});
