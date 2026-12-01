// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import type { DirEntry } from '@/features/cc-agent/workdir-browse/hooks/useFileTree';
import { DirectoryContents } from '../DirectoryContents';

beforeEach(() => {
  // Give the real virtualizer a viewport in jsdom, which has no layout engine.
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(320);
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(320);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('sorts each group by name across layouts, filtering and modification-time changes', async () => {
  const entry = (name: string, type: DirEntry['type'], mtimeMs: number): DirEntry => ({
    name, type, mtimeMs, relPath: `docs/${name}`, size: 0,
  });
  const entries = [
    entry('zulu.md', 'file', 40),
    entry('Zulu folder', 'directory', 30),
    entry('Beta.md', 'file', 20),
    entry('atlas folder', 'directory', 10),
    entry('alpha.md', 'file', 5),
  ];
  const onOpen = vi.fn();
  function Browser({ items }: { items: readonly DirEntry[] }) {
    const [grid, setGrid] = useState(false);
    const [filter, setFilter] = useState('');
    return (
      <DirectoryContents
        directory="docs"
        entries={items}
        loading={false}
        previousEntry="docs/Beta.md"
        grid={grid}
        setGrid={setGrid}
        filter={filter}
        setFilter={setFilter}
        onOpen={onOpen}
      />
    );
  }

  const view = render(<Browser items={entries} />);
  const buttons = () => Array.from(view.container.querySelectorAll<HTMLButtonElement>('button[data-file-index]'));
  const names = () => buttons().map(button => button.querySelector('.line-clamp-2')?.textContent);
  const expected = ['atlas folder', 'Zulu folder', 'alpha.md', 'Beta.md', 'zulu.md'];

  expect(names()).toEqual(expected);
  expect(entries.map(item => item.name)).toEqual(['zulu.md', 'Zulu folder', 'Beta.md', 'atlas folder', 'alpha.md']);

  const gridToggle = view.getByRole('button', { name: i18n.t('ccAgent.workdirBrowse.gridView') });
  fireEvent.click(gridToggle);
  expect(gridToggle.getAttribute('aria-pressed')).toBe('true');
  expect(names()).toEqual(expected);
  expect(buttons()[0].parentElement).toBe(buttons()[1].parentElement);

  view.rerender(<Browser items={entries.map(item => ({ ...item, mtimeMs: 100 - item.mtimeMs }))} />);
  expect(names()).toEqual(expected);
  expect(buttons()[3].getAttribute('aria-current')).toBe('true');

  fireEvent.change(view.getByPlaceholderText(i18n.t('ccAgent.workdirBrowse.filterDirectory')), {
    target: { value: ' .MD ' },
  });
  expect(names()).toEqual(['alpha.md', 'Beta.md', 'zulu.md']);
  act(() => buttons()[0].focus());
  fireEvent.keyDown(buttons()[0], { key: 'ArrowDown' });
  await waitFor(() => expect(document.activeElement).toBe(buttons()[2]));
  fireEvent.click(buttons()[2]);
  expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ relPath: 'docs/zulu.md' }));
});
