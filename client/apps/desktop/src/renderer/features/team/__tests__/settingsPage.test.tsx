// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }) }));
// 各分区内容不在这里测，换成占位
vi.mock('../pages/settings/CodeSettings', () => ({ CodeSettings: () => null }));
vi.mock('../pages/settings/GeneralSettings', () => ({ GeneralSettings: () => null }));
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

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('SettingsPage 导航（照 Multica 768 断点）', () => {
  it('900 宽窗口仍是左侧竖排导航，带分组小标题，当前项高亮', () => {
    windowWidth(900);
    renderAt('code');
    const nav = screen.getByRole('navigation', { name: 'nav.settings' });
    expect(within(nav).getAllByRole('group').map((g) => g.getAttribute('aria-label'))).toEqual([
      'settings.groups.workspace',
      'settings.groups.issues',
      'settings.groups.personal',
      'settings.groups.connections',
    ]);
    expect(within(nav).getByRole('button', { name: 'settings.code' }).getAttribute('aria-current')).toBe('page');
    expect(screen.queryByRole('combobox')).toBeNull();
    fireEvent.click(within(nav).getByRole('button', { name: 'settings.members' }));
    expect(search).toBe('?tab=members');
  });

  it('窄于 768 时导航换成按分组排的下拉，当前分区是选中值', () => {
    windowWidth(700);
    renderAt('quick-actions');
    expect(screen.queryByRole('navigation', { name: 'nav.settings' })).toBeNull();
    const picker = screen.getByRole('combobox', { name: 'nav.settings' }) as HTMLSelectElement;
    expect(picker.value).toBe('quick-actions');
    expect([...picker.querySelectorAll('optgroup')].map((g) => g.label)).toEqual([
      'settings.groups.workspace',
      'settings.groups.issues',
      'settings.groups.personal',
      'settings.groups.connections',
    ]);
    fireEvent.change(picker, { target: { value: 'code' } });
    expect(search).toBe('?tab=code');
  });
});
