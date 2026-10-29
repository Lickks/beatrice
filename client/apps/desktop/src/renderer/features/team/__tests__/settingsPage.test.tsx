// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string, o?: Record<string, unknown>) => (o?.names ? `${k}:${o.names}` : k) }) }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: { id: 'u1', name: 'Me', avatar: null } }) }));
vi.mock('../useTeamMe', () => ({ useTeamMe: () => ({ id: 'u1', display_name: 'Me' }) }));
const spaceState = vi.hoisted(() => ({ value: null as unknown }));
vi.mock('../spaces/useSpace', () => ({ useSpace: () => spaceState.value }));
// 各分区内容不在这里测，换成占位
vi.mock('../pages/settings/CodeSettings', () => ({ CodeSettings: () => null }));
vi.mock('../pages/settings/GeneralSettings', () => ({
  GeneralSettings: () => <div data-settings-anchor="name">name row</div>,
}));
vi.mock('../pages/settings/LabelsSettings', () => ({ LabelsSettings: () => null }));
vi.mock('../pages/settings/McpSettings', () => ({ McpSettings: () => null }));
vi.mock('../pages/settings/MembersSettings', () => ({ MembersSettings: () => null }));
vi.mock('../pages/settings/NotificationsSettings', () => ({ NotificationsSettings: () => null }));
vi.mock('../pages/settings/ProfileSettings', () => ({ ProfileSettings: () => null }));
vi.mock('../pages/settings/PropertiesSettings', () => ({ PropertiesSettings: () => null }));
vi.mock('../pages/settings/QuickActionsSettings', () => ({ QuickActionsSettings: () => null }));
vi.mock('../pages/settings/TemplatesSettings', () => ({ TemplatesSettings: () => null }));
vi.mock('../pages/settings/WakeupsSettings', () => ({ WakeupsSettings: () => null }));
vi.mock('../pages/settings/WorkflowsSettings', () => ({ WorkflowsSettings: () => null }));

import { SettingsPage } from '../pages/SettingsPage';

/** 窗口宽 width：只认 (max-width: Npx) 这种 query */
function windowWidth(width: number) {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: width <= Number(/max-width:\s*(\d+)px/.exec(query)?.[1] ?? Infinity),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

let search = '';
function Where() {
  search = useLocation().search;
  return null;
}
const renderAt = (tab: string) =>
  render(
    <MemoryRouter initialEntries={[`/team/s1/settings?tab=${tab}`]}>
      <SettingsPage />
      <Where />
    </MemoryRouter>,
  );

const spaceOf = (role: string) => ({
  space: { id: 's1', name: 'Acme', icon: '', role },
  members: [
    { user_id: 'u1', role: 'owner', display_name: 'Alice', username: 'alice' },
    { user_id: 'u2', role: 'admin', display_name: '', username: 'bob' },
    { user_id: 'u3', role: 'member', display_name: 'Carol', username: 'carol' },
  ],
  myId: 'u1',
  error: null,
  refresh: () => {},
});

beforeEach(() => {
  spaceState.value = spaceOf('owner');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('SettingsPage 导航（照 Multica 768 断点）', () => {
  it('900 宽窗口仍是左侧竖排导航，带分组小标题，当前项高亮', () => {
    windowWidth(900);
    renderAt('code');
    const nav = screen.getByRole('navigation', { name: 'nav.settings' });
    // 个人在最上（照 Multica），其余顺序不变
    expect(within(nav).getAllByRole('group').map((g) => g.getAttribute('aria-label'))).toEqual([
      'settings.groups.personal',
      'settings.groups.workspace',
      'settings.groups.issues',
      'settings.groups.connections',
    ]);
    expect(within(nav).getByRole('button', { name: 'settings.code' }).getAttribute('aria-current')).toBe('page');
    expect(screen.queryByRole('combobox')).toBeNull();
    fireEvent.click(within(nav).getByRole('button', { name: 'settings.members' }));
    expect(search).toBe('?tab=members');
  });

  it('窄于 768 时导航换成按分组排的下拉，当前分区是选中值', async () => {
    Element.prototype.scrollIntoView ??= () => {};
    windowWidth(700);
    renderAt('quick-actions');
    expect(screen.queryByRole('navigation', { name: 'nav.settings' })).toBeNull();
    const picker = screen.getByRole('combobox', { name: 'nav.settings' });
    expect(picker.getAttribute('data-value')).toBe('quick-actions');
    fireEvent.keyDown(picker, { key: 'ArrowDown', code: 'ArrowDown' });
    const groups = await screen.findAllByRole('group');
    expect(groups.map((g) => g.firstElementChild?.textContent)).toEqual([
      'settings.groups.workspace',
      'settings.groups.issues',
      'settings.groups.personal',
      'settings.groups.connections',
    ]);
    fireEvent.click(await screen.findByRole('option', { name: 'settings.code' }));
    expect(search).toBe('?tab=code');
  });
});

describe('SettingsPage 组头、只读、搜索', () => {
  it('「个人」组头是自己的名字，「团队空间」组头是空间名，另两组仍是纯文字', () => {
    windowWidth(900);
    renderAt('general');
    const nav = screen.getByRole('navigation', { name: 'nav.settings' });
    const header = (id: string) => within(nav).getByRole('group', { name: `settings.groups.${id}` }).firstElementChild!.textContent;
    expect(header('personal')).toContain('Me');
    expect(header('workspace')).toContain('Acme');
    expect(header('issues')).toBe('settings.groups.issues');
    expect(header('connections')).toBe('settings.groups.connections');
  });

  it('普通成员：只有所有者 / 管理员能改的分区左栏打锁、页内有提示卡并列出该找谁；其他分区没有', async () => {
    windowWidth(900);
    spaceState.value = spaceOf('member');
    renderAt('general');
    const nav = screen.getByRole('navigation', { name: 'nav.settings' });
    // 打锁的左栏项聚焦时弹提示（TeamTip），没锁的没有
    const lockTip = async (tab: string) => {
      const button = within(nav).getByRole('button', { name: `settings.${tab}` });
      fireEvent.focus(button);
      const tip = screen.queryByRole('tooltip') ?? (await screen.findByRole('tooltip', {}, { timeout: 300 }).catch(() => null));
      fireEvent.blur(button);
      return tip?.textContent ?? null;
    };
    for (const tab of ['general', 'members', 'templates', 'properties', 'code', 'mcp']) expect(await lockTip(tab)).toBe('settings.adminOnly');
    for (const tab of ['labels', 'profile', 'workflows']) expect(await lockTip(tab)).toBeNull();
    const note = screen.getByRole('note', { name: 'settings.readOnly.title' });
    expect(note.textContent).toContain('settings.readOnly.contact:Alice' + 'settings.readOnly.separator' + 'bob');
    fireEvent.click(within(nav).getByRole('button', { name: 'settings.labels' }));
    expect(screen.queryByRole('note')).toBeNull();
  });

  it('所有者和管理员看不到锁和提示卡；空间还没取到时也不先闪出来', () => {
    windowWidth(900);
    for (const value of [spaceOf('owner'), spaceOf('admin'), { ...spaceOf('member'), space: null }]) {
      spaceState.value = value;
      renderAt('general');
      const nav = screen.getByRole('navigation', { name: 'nav.settings' });
      expect(within(nav).getByRole('button', { name: 'settings.general' }).getAttribute('title')).toBeNull();
      expect(screen.queryByRole('note')).toBeNull();
      cleanup();
    }
  });

  it('搜索：命中项列表，回车切到对应分区并让那一行闪一下；没有结果写「没有匹配的设置」，× 清空回到导航', async () => {
    vi.useFakeTimers();
    windowWidth(900);
    renderAt('code');
    const box = screen.getByRole('searchbox', { name: 'team:settings.search' });
    fireEvent.change(box, { target: { value: 'zzz-nothing' } });
    expect(screen.getByText('team:settings.searchEmpty')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'team:settings.searchClear' }));
    expect(screen.getByRole('group', { name: 'settings.groups.personal' })).toBeTruthy();

    fireEvent.change(box, { target: { value: 'general.name' } });
    const options = screen.getAllByRole('option');
    expect(options[0].textContent).toContain('teamSpaces:general.name');
    // 输入法拼字中的回车不算选中
    fireEvent.keyDown(box, { key: 'Enter', isComposing: true });
    expect(search).toBe('?tab=code');
    fireEvent.keyDown(box, { key: 'Enter' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(search).toBe('?tab=general');
    const row = document.querySelector('[data-settings-anchor="name"]')!;
    expect(row.getAttribute('data-flash')).toBe('true');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1700);
    });
    expect(row.getAttribute('data-flash')).toBeNull();
    expect((box as HTMLInputElement).value).toBe('');
    vi.useRealTimers();
  });

  it('窄窗口：下拉上方也有搜索框', () => {
    windowWidth(700);
    renderAt('general');
    fireEvent.change(screen.getByRole('searchbox', { name: 'team:settings.search' }), { target: { value: 'settings.code' } });
    fireEvent.click(screen.getAllByRole('option')[0]);
    expect(search).toBe('?tab=code');
  });
});
