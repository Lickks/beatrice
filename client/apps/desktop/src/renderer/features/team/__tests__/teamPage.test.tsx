// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }) }));

import { useScrollRestore } from '../components/scrollRestore';
import { TeamPage } from '../components/TeamPage';

function observeWidth(width: number) {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private cb: ResizeObserverCallback) {}
      observe() {
        this.cb([{ contentRect: { width } } as ResizeObserverEntry], this as unknown as ResizeObserver);
      }
      disconnect() {}
    },
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('TeamPage 属性栏', () => {
  it('宽页面常驻属性栏，不出开关', () => {
    observeWidth(1400);
    render(<TeamPage title="t" aside={<div>props</div>}>body</TeamPage>);
    expect(screen.getByText('props')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'settings.properties' })).toBeNull();
  });

  it('中等宽度的页面属性栏收窄到 240px，仍然常驻', () => {
    observeWidth(900);
    render(<TeamPage title="t" aside={<div>props</div>}>body</TeamPage>);
    expect(screen.getByText('props').closest('aside')?.style.width).toBe('240px');
    expect(screen.queryByRole('button', { name: 'settings.properties' })).toBeNull();
  });

  it('Ctrl+/ 开关属性栏：宽页面收起后出「属性」开关，再按回来；输入框里不触发', () => {
    observeWidth(1400);
    render(<TeamPage title="t" aside={<div>props</div>}><input aria-label="box" /></TeamPage>);
    fireEvent.keyDown(screen.getByLabelText('box'), { key: '/', code: 'Slash', ctrlKey: true });
    expect(screen.getByText('props')).toBeTruthy();
    fireEvent.keyDown(window, { key: '/', code: 'Slash', ctrlKey: true });
    expect(screen.queryByText('props')).toBeNull();
    expect(screen.getByRole('button', { name: 'settings.properties' })).toBeTruthy();
    fireEvent.keyDown(window, { key: '/', code: 'Slash', ctrlKey: true });
    expect(screen.getByText('props')).toBeTruthy();
  });

  it('窄页面收起属性栏，点开关才浮出来，正文盖遮罩，点遮罩收回', () => {
    observeWidth(700);
    render(<TeamPage title="t" aside={<div>props</div>}>body</TeamPage>);
    expect(screen.queryByText('props')).toBeNull();
    expect(screen.queryByTestId('aside-scrim')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'settings.properties' }));
    expect(screen.getByText('props')).toBeTruthy();
    fireEvent.click(screen.getByTestId('aside-scrim'));
    expect(screen.queryByText('props')).toBeNull();
  });

  it('页面可以调收窄的宽度和分界', () => {
    observeWidth(1240);
    render(
      <TeamPage title="t" asideWidePage={1400} asideNarrowWidth={288} aside={<div>props</div>}>
        body
      </TeamPage>,
    );
    expect(screen.getByText('props').closest('aside')?.style.width).toBe('288px');
  });
});

describe('TeamPage 手动收起属性栏', () => {
  it('给了 asideCollapseKey 时宽窗口也有开关，收起后记在本机', () => {
    observeWidth(1400);
    localStorage.removeItem('acc.aside');
    render(<TeamPage title="t" asideCollapseKey="acc.aside" aside={<div>props</div>}>body</TeamPage>);
    expect(screen.getByText('props')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'settings.properties' }));
    expect(screen.queryByText('props')).toBeNull();
    expect(localStorage.getItem('acc.aside')).toBe('1');
    cleanup();
    render(<TeamPage title="t" asideCollapseKey="acc.aside" aside={<div>props</div>}>body</TeamPage>);
    expect(screen.queryByText('props')).toBeNull();
  });
});

describe('TeamPage 属性栏红点与打开请求', () => {
  it('属性栏没打开时红点在开关上；asideOpenRequest 变了就浮出属性栏，红点消失', () => {
    observeWidth(700);
    const { rerender } = render(<TeamPage title="t" asideBadge aside={<div>props</div>}>body</TeamPage>);
    expect(screen.getByTestId('aside-badge')).toBeTruthy();
    rerender(<TeamPage title="t" asideBadge asideOpenRequest={1} aside={<div>props</div>}>body</TeamPage>);
    expect(screen.getByText('props')).toBeTruthy();
    expect(screen.queryByTestId('aside-badge')).toBeNull();
  });

  it('宽页面手动收起后，asideOpenRequest 把它重新常驻并记住', () => {
    observeWidth(1400);
    localStorage.setItem('acc.aside', '1');
    const { rerender } = render(<TeamPage title="t" asideCollapseKey="acc.aside" aside={<div>props</div>}>body</TeamPage>);
    expect(screen.queryByText('props')).toBeNull();
    rerender(<TeamPage title="t" asideCollapseKey="acc.aside" asideOpenRequest={1} aside={<div>props</div>}>body</TeamPage>);
    expect(screen.getByText('props')).toBeTruthy();
    expect(localStorage.getItem('acc.aside')).toBe('0');
  });
});

describe('TeamPage 窗口按钮让位', () => {
  it('Windows 上标题行右侧给窗口按钮让位；windowInset={false} 时不让', () => {
    observeWidth(1400);
    vi.stubGlobal('electronAPI', { platform: 'win32' });
    const { container, rerender } = render(<TeamPage title="t">body</TeamPage>);
    expect(container.querySelector('header')?.className).toContain('pr-40');
    rerender(<TeamPage title="t" windowInset={false}>body</TeamPage>);
    expect(container.querySelector('header')?.className).not.toContain('pr-40');
  });
});

describe('TeamPage 列表页头', () => {
  it('给了 icon 就显示大标题和计数', () => {
    observeWidth(1400);
    const Icon = () => <svg data-testid="icon" />;
    render(<TeamPage title="任务" icon={Icon as never} count="共 3 条">body</TeamPage>);
    expect(screen.getByTestId('icon')).toBeTruthy();
    expect(screen.getByRole('heading', { name: '任务' }).className).toContain('text-lg');
    expect(screen.getByText('共 3 条')).toBeTruthy();
  });
});

describe('TeamPage 拖宽属性栏', () => {
  it('给了 asideResizeKey 才有拖柄；本机记的宽度生效，但不超过页面一半；双击回到默认', () => {
    observeWidth(1400);
    localStorage.setItem('acc.asideWidth', '400');
    render(<TeamPage title="t" aside={<div>props</div>}>body</TeamPage>);
    expect(screen.queryByTestId('aside-resize')).toBeNull();
    expect(screen.getByText('props').closest('aside')?.style.width).toBe('320px');
    cleanup();
    render(<TeamPage title="t" asideResizeKey="acc.asideWidth" aside={<div>props</div>}>body</TeamPage>);
    expect(screen.getByText('props').closest('aside')?.style.width).toBe('400px');
    fireEvent.doubleClick(screen.getByTestId('aside-resize'));
    expect(screen.getByText('props').closest('aside')?.style.width).toBe('320px');
    cleanup();
    observeWidth(780);
    localStorage.setItem('acc.asideWidth', '400');
    render(<TeamPage title="t" asideResizeKey="acc.asideWidth" aside={<div>props</div>}>body</TeamPage>);
    expect(screen.getByText('props').closest('aside')?.style.width).toBe('390px');
  });
});

describe('useScrollRestore', () => {
  function Scroller({ k, ready = true }: { k: string; ready?: boolean }) {
    const [el, setEl] = useState<HTMLDivElement | null>(null);
    useScrollRestore(k, el, ready);
    return <div ref={setEl} data-testid="scroller" />;
  }

  it('离开时记下滚动位置，同一个 key 再挂上、内容就绪后滚回去；别的 key 从顶上开始', () => {
    render(<Scroller k="acc:a" />);
    const el = screen.getByTestId('scroller');
    el.scrollTop = 240;
    fireEvent.scroll(el);
    cleanup();
    render(<Scroller k="acc:b" />);
    expect(screen.getByTestId('scroller').scrollTop).toBe(0);
    cleanup();
    const { rerender } = render(<Scroller k="acc:a" ready={false} />);
    expect(screen.getByTestId('scroller').scrollTop).toBe(0);
    rerender(<Scroller k="acc:a" />);
    expect(screen.getByTestId('scroller').scrollTop).toBe(240);
  });
});
