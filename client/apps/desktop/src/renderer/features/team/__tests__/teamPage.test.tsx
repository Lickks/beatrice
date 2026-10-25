// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }) }));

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
    expect(screen.getByText('props').closest('aside')?.className).toContain('w-[240px]');
    expect(screen.queryByRole('button', { name: 'settings.properties' })).toBeNull();
  });

  it('窄页面收起属性栏，点开关才浮出来', () => {
    observeWidth(700);
    render(<TeamPage title="t" aside={<div>props</div>}>body</TeamPage>);
    expect(screen.queryByText('props')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'settings.properties' }));
    expect(screen.getByText('props')).toBeTruthy();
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
