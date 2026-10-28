// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useTeamGlobalShortcuts, useTeamShortcut } from '../useTeamShortcut';

afterEach(cleanup);

function Probe({ id, run }: { id: Parameters<typeof useTeamShortcut>[0]; run: () => void }) {
  useTeamShortcut(id, run);
  return <input aria-label="box" />;
}

describe('useTeamShortcut', () => {
  it('单键条目（C 新建任务）在输入框里、有弹窗时让路', () => {
    const run = vi.fn();
    const { rerender } = render(<Probe id="team-new-issue" run={run} />);
    fireEvent.keyDown(screen.getByLabelText('box'), { key: 'c', code: 'KeyC' });
    expect(run).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: 'c', code: 'KeyC' });
    expect(run).toHaveBeenCalledTimes(1);
    rerender(<><Probe id="team-new-issue" run={run} /><div role="dialog" /></>);
    fireEvent.keyDown(window, { key: 'c', code: 'KeyC' });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('Ctrl+K 在输入框里也生效', () => {
    const run = vi.fn();
    render(<Probe id="team-search" run={run} />);
    fireEvent.keyDown(screen.getByLabelText('box'), { key: 'k', code: 'KeyK', ctrlKey: true });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('候选列表开着时 Ctrl+K 让给列表移动高亮，不触发全局搜索', () => {
    const run = vi.fn();
    render(<><Probe id="team-search" run={run} /><div role="listbox" data-picker-keys="" /></>);
    fireEvent.keyDown(screen.getByLabelText('box'), { key: 'k', code: 'KeyK', ctrlKey: true });
    expect(run).not.toHaveBeenCalled();
  });
});

function Shell({ ask }: { ask?: () => void }) {
  useTeamGlobalShortcuts('s1');
  return (
    <>
      <div data-testid="where">{useLocation().pathname}</div>
      {ask && <button type="button" data-team-ask-employee onClick={ask}>ask</button>}
    </>
  );
}

const renderAt = (path: string, ask?: () => void) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="*" element={<Shell ask={ask} />} />
      </Routes>
    </MemoryRouter>,
  );
const where = () => screen.getByTestId('where').textContent;
const ctrlJ = () => fireEvent.keyDown(window, { key: 'j', code: 'KeyJ', ctrlKey: true });

describe('useTeamGlobalShortcuts', () => {
  it('Ctrl+J 进「对话」，再按回到进来前的页面', () => {
    renderAt('/team/s1/projects');
    ctrlJ();
    expect(where()).toBe('/team/s1/chat');
    ctrlJ();
    expect(where()).toBe('/team/s1/projects');
  });

  it('任务详情里 Ctrl+J 点「问员工」，不换页', () => {
    const ask = vi.fn();
    renderAt('/team/s1/issues/i1', ask);
    ctrlJ();
    expect(ask).toHaveBeenCalledTimes(1);
    expect(where()).toBe('/team/s1/issues/i1');
  });

  it('Ctrl+[ / Ctrl+] 后退前进', () => {
    renderAt('/team/s1/projects');
    ctrlJ();
    fireEvent.keyDown(window, { key: '[', code: 'BracketLeft', ctrlKey: true });
    expect(where()).toBe('/team/s1/projects');
    fireEvent.keyDown(window, { key: ']', code: 'BracketRight', ctrlKey: true });
    expect(where()).toBe('/team/s1/chat');
  });
});
