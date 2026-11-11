// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('../catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({ members: [], actorName: () => '' }),
}));

import { ListFilterMenu } from '../../components/ListToolbar';
import { OptionsPicker } from '../pickers';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const menu = () => (
  <div role="dialog">
    {['status', 'priority'].map((k) => (
      <OptionsPicker
        key={k}
        multiple
        side="right"
        ariaLabel={k}
        searchable={false}
        options={[{ value: `${k}-1`, label: `${k} one` }]}
        selected={[]}
        onSelect={() => {}}
        trigger={<button type="button">{k}</button>}
      />
    ))}
  </div>
);
const trigger = (k: string) => screen.getByRole('button', { name: k });
const listbox = (k: string) => screen.queryByRole('listbox', { name: k });

describe('二级菜单悬停展开（照 Multica DropdownMenuSub）', () => {
  it('停在一级项上就展开，换到另一行时上一个收起；斜着快速划过不换', () => {
    vi.useFakeTimers();
    render(menu());
    fireEvent.mouseEnter(trigger('status'));
    expect(listbox('status')).toBeNull();
    act(() => void vi.advanceTimersByTime(100));
    expect(listbox('status')).not.toBeNull();

    fireEvent.mouseEnter(trigger('priority'));
    fireEvent.mouseLeave(trigger('priority'));
    act(() => void vi.advanceTimersByTime(100));
    expect(listbox('status')).not.toBeNull(); // 只是路过

    fireEvent.mouseEnter(trigger('priority'));
    act(() => void vi.advanceTimersByTime(100));
    expect(listbox('priority')).not.toBeNull();
    expect(listbox('status')).toBeNull();
  });

  it('悬停展开后再点一下不会合上；→ 展开，← 收起', () => {
    vi.useFakeTimers();
    render(menu());
    fireEvent.mouseEnter(trigger('status'));
    act(() => void vi.advanceTimersByTime(100));
    fireEvent.click(trigger('status'));
    expect(listbox('status')).not.toBeNull();

    fireEvent.keyDown(screen.getByRole('option', { name: /status one/ }), { key: 'ArrowLeft' });
    expect(listbox('status')).toBeNull();

    fireEvent.keyDown(trigger('priority'), { key: 'ArrowRight' });
    expect(listbox('priority')).not.toBeNull();
  });

  it('↓↑ 在同一菜单的二级项之间移动并收起已开的那个', () => {
    render(menu());
    trigger('status').focus();
    fireEvent.keyDown(trigger('status'), { key: 'ArrowRight' });
    expect(listbox('status')).not.toBeNull();
    fireEvent.keyDown(trigger('status'), { key: 'ArrowDown' });
    expect(document.activeElement).toBe(trigger('priority'));
    expect(listbox('status')).toBeNull();
    fireEvent.keyDown(trigger('priority'), { key: 'ArrowDown' });
    expect(document.activeElement).toBe(trigger('status'));
  });
});

describe('列表「筛选」浮层的二级菜单（项目列表用的 ListFilterMenu）', () => {
  const dims = [
    { key: 'status', label: '状态', options: [{ value: 's1', label: '进行中' }] },
    { key: 'priority', label: '优先级', options: [{ value: 'p1', label: '高' }] },
  ];

  it('鼠标放到「状态」上列表直接展开，放到「优先级」上上一个收起', () => {
    vi.useFakeTimers();
    render(<ListFilterMenu dims={dims} filters={{}} onToggle={() => {}} onClear={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'list.filter' }));
    const panel = screen.getByRole('dialog', { name: 'list.filter' });
    const row = (label: string) => within(panel).getByRole('button', { name: new RegExp(`^${label}`) });

    fireEvent.mouseEnter(row('状态'));
    act(() => void vi.advanceTimersByTime(100));
    expect(listbox('状态')).not.toBeNull();

    fireEvent.mouseEnter(row('优先级'));
    act(() => void vi.advanceTimersByTime(100));
    expect(listbox('优先级')).not.toBeNull();
    expect(listbox('状态')).toBeNull();
  });
});
