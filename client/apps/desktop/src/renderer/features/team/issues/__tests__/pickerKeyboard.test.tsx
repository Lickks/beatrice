// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('../catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({ members: [], actorName: () => '' }),
}));

import { OptionsPicker, type PickerOption } from '../pickers';

afterEach(cleanup);

const OPTIONS: PickerOption[] = [
  { value: '', label: '无负责人', empty: true },
  { value: 'a', label: '张三' },
  { value: 'b', label: '李四', disabled: true },
  { value: 'c', label: 'Carol' },
];

function open(options = OPTIONS) {
  const onSelect = vi.fn();
  render(
    <OptionsPicker
      trigger={<button>pick</button>}
      options={options}
      selected={[]}
      onSelect={onSelect}
      ariaLabel="picker"
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: 'picker' }));
  return { onSelect, input: screen.getByPlaceholderText('picker.search') };
}

describe('OptionsPicker keyboard and pinyin search', () => {
  it('ArrowDown/ArrowUp wrap around, skip disabled rows, and Enter picks the highlighted one', () => {
    const { onSelect, input } = open();
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(screen.getByRole('option', { name: /张三/ }).hasAttribute('data-highlighted')).toBe(
      true,
    );
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(screen.getByRole('option', { name: /Carol/ }).hasAttribute('data-highlighted')).toBe(
      true,
    );
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(screen.getByRole('option', { name: /无负责人/ }).hasAttribute('data-highlighted')).toBe(
      true,
    );
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSelect).toHaveBeenCalledWith('c');
  });

  it('typing highlights the first real hit (not the clear row) and Enter picks it', () => {
    const { onSelect, input } = open();
    fireEvent.change(input, { target: { value: 'zs' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSelect).toHaveBeenCalledWith('a');
  });

  it('Enter does nothing while an IME is composing (isComposing or keyCode 229)', () => {
    const { onSelect, input } = open();
    fireEvent.change(input, { target: { value: 'carol' } });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSelect).toHaveBeenCalledWith('c');
  });

  it('Enter without a highlight never picks the clear row', () => {
    const { onSelect, input } = open([OPTIONS[0]]);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('finds 张三 by full pinyin, initials, and not by an unrelated query', () => {
    const { input } = open();
    fireEvent.change(input, { target: { value: 'zhangsan' } });
    expect(screen.queryByRole('option', { name: /张三/ })).not.toBeNull();
    expect(screen.queryByRole('option', { name: /Carol/ })).toBeNull();
    fireEvent.change(input, { target: { value: 'zs' } });
    expect(screen.queryByRole('option', { name: /张三/ })).not.toBeNull();
    fireEvent.change(input, { target: { value: 'wang' } });
    expect(screen.queryByRole('option', { name: /张三/ })).toBeNull();
  });
});
