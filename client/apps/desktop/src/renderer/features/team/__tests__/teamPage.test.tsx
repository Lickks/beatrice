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

  it('窄页面收起属性栏，点开关才浮出来', () => {
    observeWidth(900);
    render(<TeamPage title="t" aside={<div>props</div>}>body</TeamPage>);
    expect(screen.queryByText('props')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'settings.properties' }));
    expect(screen.getByText('props')).toBeTruthy();
  });
});
