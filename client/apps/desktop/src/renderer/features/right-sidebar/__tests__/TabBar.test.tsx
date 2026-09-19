// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Sortable, { type SortableEvent } from 'sortablejs';

// react-i18next 走 key 透传(仓库同款,见 RightSidebarShell.test.ts):label 直接是 i18n key。
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { TabPillShell, TabStrip } from '../TabBar';
import type { TabState } from '../types';

// 两个不同 kind 的 tab —— 未注册 plugin 时走 fallback 图标/标题,label 即 KIND_LABEL_KEY。
const TABS: TabState[] = [
  { id: 'tab-file', kind: 'file-browser', state: null },
  { id: 'tab-web', kind: 'web-browser', state: null },
  { id: 'tab-orca', kind: 'orca-workers', state: null },
];
const LABEL_FILE = 'rightSidebar.tabs.kinds.fileBrowser';
const LABEL_WEB = 'rightSidebar.tabs.kinds.browser';
const LABEL_ORCA = 'rightSidebar.tabs.kinds.collaboration';

/** 由 tab 的可见标题回溯到它所在的 pill 根节点(带 onAuxClick 的那层 `.group` div)。 */
function pillFor(labelKey: string): HTMLElement {
  const pill = screen.getByText(labelKey).closest('.group');
  if (!pill) throw new Error(`未找到 label=${labelKey} 对应的 tab pill`);
  return pill as HTMLElement;
}

// @testing-library 当前版本无 fireEvent.auxClick 简写;真实中键/右键在 Chromium 里派发的
// 是冒泡的原生 `auxclick`(button 1/2),React 的 onAuxClick 监听它 —— 这里手动构造派发,
// 与真实手势一致。
function fireAux(el: HTMLElement, button: number): void {
  fireEvent(el, new MouseEvent('auxclick', { button, bubbles: true, cancelable: true }));
}

function renderStrip(overrides?: {
  onClose?: () => void;
  onActivate?: () => void;
  onReorder?: (orderedIds: string[]) => void;
  extraTabs?: ReactNode;
}) {
  const onClose = vi.fn(overrides?.onClose);
  const onActivate = vi.fn(overrides?.onActivate);
  const onReorder = vi.fn(overrides?.onReorder);
  render(
    <TabStrip
      tabs={TABS}
      activeTabId={null}
      onActivate={onActivate}
      onClose={onClose}
      onReorder={onReorder}
      onAdd={vi.fn()}
      extraTabs={overrides?.extraTabs}
    />,
  );
  return { onClose, onActivate, onReorder };
}

afterEach(() => cleanup());

describe('TabStrip 中键关闭 tab', () => {
  it('renders the collaboration tab fallback label when the plugin is not registered', () => {
    renderStrip();
    expect(screen.getByText(LABEL_ORCA)).toBeTruthy();
  });

  it('中键(button === 1)关闭被点击的 tab,并传入正确的 tab id', () => {
    const { onClose, onActivate } = renderStrip();
    fireAux(pillFor(LABEL_FILE), 1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith('tab-file');
    // 中键不应误触发激活(激活是 pill 内主键 onClick)。
    expect(onActivate).not.toHaveBeenCalled();
  });

  it('中键关闭第二个 tab 时传入的是它自己的 id(而非首个)', () => {
    const { onClose } = renderStrip();
    fireAux(pillFor(LABEL_WEB), 1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith('tab-web');
  });

  it('右键(button === 2)不关闭 tab —— 右键仍归右键菜单', () => {
    const { onClose } = renderStrip();
    fireAux(pillFor(LABEL_FILE), 2);
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('TabStrip 页签溢出（照 ZCode 侧栏：先分摊宽度，装不下才横滑）', () => {
  function scrollerOf(): HTMLElement {
    const strip = screen.getByTestId('right-sidebar-tab-strip');
    const el = strip.querySelector<HTMLElement>('.overflow-x-auto');
    if (!el) throw new Error('tabs scroll container not found');
    return el;
  }

  /** 让这个容器在这个用例里"看起来"溢出了（jsdom 不做布局）。 */
  function fakeOverflow(el: HTMLElement, clientWidth: number, scrollWidth: number): void {
    Object.defineProperty(el, 'clientWidth', { value: clientWidth, configurable: true });
    Object.defineProperty(el, 'scrollWidth', { value: scrollWidth, configurable: true });
  }

  it('横滑容器按内容宽待着，页签少时「+」紧贴最后一个页签', () => {
    renderStrip({ extraTabs: <div data-testid="terminal-tabs">Terminal</div> });
    const cls = scrollerOf().classList;
    // 曾经给它加过 flex-1（照 ZCode 的 `flex-1 overflow-x-auto` 抄）。那是错的：
    // 容器永远占满整行，页签少时「+」被顶到面板最右端、离最后一个页签一大段空白。
    // ZCode 那条 flex-1 成立是因为它的「+」在横滑容器里面、随页签一起滚。
    expect(cls.contains('flex-1')).toBe(false);
    // 内容宽 = 页签宽；min-w-0 让它装不下时还能被收缩（收缩才有分摊）。
    expect(cls.contains('min-w-0')).toBe(true);
  });

  it('两类页签的分组都不生成盒子 —— 页签是同一条弹性行的同级子项', () => {
    renderStrip({ extraTabs: <div data-testid="terminal-tabs">Terminal</div> });
    const rsbList = document.querySelector<HTMLElement>('[data-sortable-id="tab-file"]')?.parentElement;
    const terminalTabs = screen.getByTestId('terminal-tabs');
    const sharedRow = terminalTabs.parentElement;

    // `contents`：分组只表达 DOM 归属（两个排序域、两个 store），布局上不该再切一刀。
    // 分组各自成为一个 flex item 时会分不出正确宽度：实测 3 RSB + 5 终端时 RSB 那组
    // 被挤到 0 宽、终端保持自然宽，而 RSB 的页签照旧画在终端页签身上 —— 两排字叠成
    // 一团，正是用户截图里的样子。
    expect(rsbList?.classList.contains('contents')).toBe(true);
    // 两者于是成为同一行的兄弟，一起参与分摊。
    expect(rsbList?.parentElement).toBe(sharedRow);
    expect(sharedRow?.classList.contains('flex')).toBe(true);
    expect(sharedRow?.classList.contains('w-full')).toBe(true);
    // 终端那侧的 `contents` 由 WorkspaceTerminalTabs 自己给（本用例的 extraTabs 是个
    // 假 div，断言它等于在测测试替身）—— 见该组件测试的 shareRow 用例。
  });

  it('每个 RSB 页签的槽位可伸缩，且有下限（不被压成认不出的碎片）', () => {
    renderStrip();
    const slot = document.querySelector<HTMLElement>('[data-sortable-id="tab-file"]');
    const cls = slot?.className ?? '';
    // 下限 3.75rem = 60px（ZCode 侧栏页签的 min-w-15），上限沿用页签原来的 144px。
    expect(cls).toContain('min-w-[3.75rem]');
    expect(cls).toContain('max-w-36');
    // 槽位的父节点（SortableList 那层）是 `contents`、不生成盒子，因此槽位实际是
    // 宿主那条弹性行的子项 —— 与终端页签同处一行、一起分摊。
    const list = slot?.parentElement;
    expect(list?.classList.contains('contents')).toBe(true);
    expect(list?.parentElement?.classList.contains('flex')).toBe(true);
  });

  it('页签本体填满槽位，宽度判据只有一处', () => {
    renderStrip();
    const slot = document.querySelector<HTMLElement>('[data-sortable-id="tab-file"]');
    const pill = slot?.firstElementChild as HTMLElement | null;
    // 页签自己不再定宽（w-auto / max-w-36 被覆盖），跟着槽位走。
    expect(pill?.classList.contains('w-full')).toBe(true);
    expect(pill?.classList.contains('max-w-none')).toBe(true);
    expect(pill?.classList.contains('max-w-36')).toBe(false);
  });

  it('溢出时竖向滚轮折成横向滚动', () => {
    renderStrip();
    const el = scrollerOf();
    fakeOverflow(el, 500, 900);
    el.scrollLeft = 100;

    const event = new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true });
    el.dispatchEvent(event);

    expect(el.scrollLeft).toBe(220);
    // 接管了就要拦掉默认行为，否则页面（面板）会跟着一起滚。
    expect(event.defaultPrevented).toBe(true);
  });

  it('已经滚到两端时把滚轮让回外层', () => {
    renderStrip();
    const el = scrollerOf();
    fakeOverflow(el, 500, 900);

    // 最左还往回滚：不拦，交回给面板。
    el.scrollLeft = 0;
    const atStart = new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true });
    el.dispatchEvent(atStart);
    expect(atStart.defaultPrevented).toBe(false);
    expect(el.scrollLeft).toBe(0);

    // 最右还往前滚：同样不拦。
    el.scrollLeft = 400;
    const atEnd = new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true });
    el.dispatchEvent(atEnd);
    expect(atEnd.defaultPrevented).toBe(false);
  });

  it('没有溢出时不动滚轮', () => {
    renderStrip();
    const el = scrollerOf();
    fakeOverflow(el, 500, 500);
    const event = new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true });
    el.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  });

  it('Shift+滚轮与横向手势交给浏览器原生处理', () => {
    renderStrip();
    const el = scrollerOf();
    fakeOverflow(el, 500, 900);
    el.scrollLeft = 100;

    const shift = new WheelEvent('wheel', {
      deltaY: 120,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    el.dispatchEvent(shift);
    expect(shift.defaultPrevented).toBe(false);
    expect(el.scrollLeft).toBe(100);

    const horizontal = new WheelEvent('wheel', {
      deltaY: 120,
      deltaX: 40,
      bubbles: true,
      cancelable: true,
    });
    el.dispatchEvent(horizontal);
    expect(horizontal.defaultPrevented).toBe(false);
    expect(el.scrollLeft).toBe(100);
  });
});

describe('TabStrip 拖拽重排', () => {
  it('RSB 页签与终端页签保持在同一 flex 行', () => {
    renderStrip({ extraTabs: <div data-testid="terminal-tabs">Terminal</div> });
    const rsbList = document.querySelector<HTMLElement>('[data-sortable-id="tab-file"]')?.parentElement;
    const terminalTabs = screen.getByTestId('terminal-tabs');
    const sharedRow = terminalTabs.parentElement;

    expect(rsbList?.parentElement).toBe(sharedRow);
    expect(sharedRow?.classList.contains('flex')).toBe(true);
    // `w-full` 是"先分摊、装不下才滚"的前提：行若按内容宽（w-max）排，flex 行永远
    // 等于 max-content，收缩根本不会发生，页签只会被裁掉。
    expect(sharedRow?.classList.contains('w-full')).toBe(true);
  });
  it('drop 后按新顺序上报全部 tab id,并让 React 保持 DOM 唯一写入者', () => {
    const { onReorder } = renderStrip();
    const firstRow = document.querySelector<HTMLElement>('[data-sortable-id="tab-file"]');
    const list = firstRow?.parentElement;
    if (!firstRow || !list) throw new Error('sortable tab list not found');

    const sortable = Sortable.get(list);
    const onEnd = sortable?.option('onEnd') as ((evt: SortableEvent) => void) | undefined;
    if (!onEnd) throw new Error('Sortable onEnd handler not found');

    // 模拟 SortableJS 在 drop 前已把首项移到末尾;onEnd 应先还原 DOM,
    // 再把目标顺序交给 React/store,避免 Sortable 与 React 同时改 children。
    list.appendChild(firstRow);
    act(() => {
      onEnd({ item: firstRow, from: list, oldIndex: 0, newIndex: 2 } as SortableEvent);
    });

    expect(onReorder).toHaveBeenCalledWith(['tab-web', 'tab-orca', 'tab-file']);
    expect(Array.from(list.children).map((row) => row.getAttribute('data-sortable-id'))).toEqual([
      'tab-file',
      'tab-web',
      'tab-orca',
    ]);
  });

  it('关闭按钮不作为拖拽起点', () => {
    renderStrip();
    const close = screen.getAllByRole('button', {
      name: 'rightSidebar.tabs.tabCloseAria',
    })[0];
    expect(close?.hasAttribute('data-no-drag')).toBe(true);
  });
});

describe('TabStrip 选中标记', () => {
  // active 页签挂载时会把自身滚进容器视口，jsdom 没有 Element.prototype.scrollTo。
  beforeEach(() => {
    Element.prototype.scrollTo ??= () => {};
  });

  it('activeTabId 为 null 时没有任何页签带选中标记', () => {
    // 终端占着内容区时 Shell 传的就是 null —— 那一刻 RSB 侧没有页签是用户正看着的，
    // 所以文件浏览器那些不该继续亮着。
    renderStrip();
    expect(document.querySelectorAll('[data-active]')).toHaveLength(0);
  });

  it('activeTabId 命中的那一个才带选中标记', () => {
    render(
      <TabStrip
        tabs={TABS}
        activeTabId="tab-web"
        onActivate={vi.fn()}
        onClose={vi.fn()}
        onReorder={vi.fn()}
        onAdd={vi.fn()}
      />,
    );
    const marked = document.querySelectorAll('[data-active]');
    expect(marked).toHaveLength(1);
    expect(marked[0].closest('[data-sortable-id]')?.getAttribute('data-sortable-id')).toBe(
      'tab-web',
    );
  });
});

describe('TabPillShell 标题渐隐按需上', () => {
  const LONG_TITLE = 'Terminal 12 — a very long title that cannot fit';
  const SHORT_TITLE = '终端 1';

  function renderPill(title: string, fadeTitle: boolean) {
    render(
      <TabPillShell
        active={false}
        icon={null}
        title={title}
        fadeTitle={fadeTitle}
        onActivate={vi.fn()}
        onClose={vi.fn()}
        closeAriaLabel="close"
      />,
    );
    return screen.getByText(title);
  }

  afterEach(() => vi.restoreAllMocks());

  it('标题没被裁就不上遮罩', () => {
    // 遮罩无条件压掉右缘 0.5rem，标题短时那一段就是末字本身：「终端 1」的数字会被
    // 压成发虚的灰字，这是用户实际看到的问题。
    vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockReturnValue(51);
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(51);
    expect(renderPill(SHORT_TITLE, true).hasAttribute('data-title-fade')).toBe(false);
  });

  it('标题真被裁时才上遮罩', () => {
    // 断的是组件自己的标记而不是 style.maskImage：遮罩值里带 calc()，jsdom 的样式
    // 解析会整条丢掉（真实 Chromium 正常），按 style 断言测不出东西。
    vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockReturnValue(300);
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(144);
    expect(renderPill(LONG_TITLE, true).hasAttribute('data-title-fade')).toBe(true);
  });

  it('没开 fadeTitle 的页签永远不上遮罩', () => {
    vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockReturnValue(300);
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(144);
    expect(renderPill(LONG_TITLE, false).hasAttribute('data-title-fade')).toBe(false);
  });
});

describe('TabPillShell × 不占布局宽度（页签挤窄时保住标题）', () => {
  function renderPill(closeVisibility?: 'hover' | 'always', className?: string) {
    render(
      <TabPillShell
        active={false}
        icon={null}
        title="浏览器"
        onActivate={vi.fn()}
        onClose={vi.fn()}
        closeAriaLabel="close"
        closeVisibility={closeVisibility}
        className={className}
      />,
    );
    const pill = document.querySelector('.group') as HTMLElement;
    const close = screen.getByLabelText('close');
    return { pill, close };
  }

  afterEach(() => vi.restoreAllMocks());

  it('× 是绝对定位，标题因此能一路铺到右内边距', () => {
    // 原来「×」是行内 flex 子项（opacity-0 只是看不见，位置照占 16px）。页签最窄
    // 只到 60px，固定开销 32px + × 16px 正好吃光 —— 标题可用宽归零，只剩一个图标。
    const { close } = renderPill();
    expect(close.className).toContain('absolute');
    // 绝对定位的元素不参与 flex 布局；`shrink-0` 是行内子项才需要的。
    expect(close.className).not.toContain('shrink-0');
  });

  it('内边距/间距照 ZCode 口径（左 6 / 右 8 / 间距 4）', () => {
    const { pill } = renderPill();
    expect(pill.className).toContain('pl-1.5');
    expect(pill.className).toContain('pr-2');
    expect(pill.className).toContain('gap-1');
    // 旧的开销类不许残留（它们就是标题被挤没的直接原因）。
    expect(pill.className).not.toContain('px-2.5');
    expect(pill.className).not.toContain('gap-1.5');
    // 绝对定位的 × 需要 pill 做定位锚点。
    expect(pill.className).toContain('relative');
  });

  it('hover 显形的 × 隐藏时必须同时不可点', () => {
    // × 现在盖在标题右端：只设 opacity-0 的话，一枚看不见的按钮仍可点，误点范围
    // 落在文字里 —— 用户想点页签却被关掉了。
    const { close } = renderPill('hover');
    expect(close.className).toContain('opacity-0');
    expect(close.className).toContain('pointer-events-none');
    expect(close.className).toContain('group-hover:pointer-events-auto');
    expect(close.className).toContain('group-hover:opacity-100');
  });

  it('常驻的 × 不做显隐切换', () => {
    const { close } = renderPill('always');
    expect(close.className).not.toContain('opacity-0');
    expect(close.className).not.toContain('pointer-events-none');
  });

  it('标题右缘按 × 是否常驻预留渐隐量', () => {
    // × 不占布局，让位只能靠把标题末段压透明（ZCode 的 --tab-fade-offset 同款）；
    // 常驻 × 等于永远让位，hover 显形的则划过才让。
    expect(renderPill('always').pill.className).toContain('[--tab-fade-offset:1.25rem]');
    cleanup();
    const { pill } = renderPill('hover');
    expect(pill.className).toContain('[--tab-fade-offset:0px]');
    expect(pill.className).toContain('group-hover:[--tab-fade-offset:1.25rem]');
  });

  it('开了 fadeTitle 的标题裁掉而不是打省略号', () => {
    // 省略号正好落在 × 的让位区里，与渐隐叠起来是一段认不出的糊字。
    render(
      <TabPillShell
        active={false}
        icon={null}
        title="很长的标题"
        fadeTitle
        onActivate={vi.fn()}
        onClose={vi.fn()}
        closeAriaLabel="close"
      />,
    );
    const title = screen.getByText('很长的标题');
    expect(title.className).toContain('overflow-hidden');
    expect(title.className).toContain('whitespace-nowrap');
    expect(title.className).not.toContain('truncate');
  });

  it('RSB 页签也吃这一套（TabPill 传了 fadeTitle 与 hover 显形的 ×）', () => {
    renderStrip();
    const pill = pillFor(LABEL_FILE);
    const close = screen.getAllByLabelText('rightSidebar.tabs.tabCloseAria')[0];
    expect(close.className).toContain('absolute');
    // 标题被裁时走渐隐那套（jsdom 测不到布局，此时不上遮罩，但裁切口径必须一致）。
    const title = pill.querySelector('span.overflow-hidden');
    expect(title).not.toBeNull();
    expect(title?.className).toContain('overflow-hidden');
    expect(title?.className).not.toContain('truncate');
  });
});

describe('TabStrip 未知 kind 前向兼容(2026-07-09 React #130 事故回归)', () => {
  // DB 里的 kind 是自由文本:更新版本 / 并行 dev 分支可能写入本版本不认识的
  // kind(事故实例:'orca-workers',该 kind 现已注册,用例改用仍未注册的假想
  // kind 保持回归意图)。老版本渲染时必须兜底,不能崩整棵路由树。
  const UNKNOWN_TAB = {
    id: 'tab-future',
    kind: 'kind-from-future-version',
    state: null,
  } as unknown as TabState;
  const LABEL_UNKNOWN = 'rightSidebar.tabs.kinds.unknown';

  it('未知 kind 的 tab 正常渲染为「未知标签页」pill,不抛 React #130', () => {
    render(
      <TabStrip
        tabs={[...TABS, UNKNOWN_TAB]}
        activeTabId={null}
        onActivate={vi.fn()}
        onClose={vi.fn()}
        onReorder={vi.fn()}
        onAdd={vi.fn()}
      />,
    );
    // 已知 tab 不受影响,未知 tab 以 fallback label 显示
    expect(screen.getByText(LABEL_FILE)).toBeTruthy();
    expect(screen.getByText(LABEL_UNKNOWN)).toBeTruthy();
  });

  it('未知 kind 的 tab 可以被关闭(用户能自行清掉新版本留下的 tab)', () => {
    const onClose = vi.fn();
    render(
      <TabStrip
        tabs={[UNKNOWN_TAB]}
        activeTabId={null}
        onActivate={vi.fn()}
        onClose={onClose}
        onReorder={vi.fn()}
        onAdd={vi.fn()}
      />,
    );
    fireAux(pillFor(LABEL_UNKNOWN), 1);
    expect(onClose).toHaveBeenCalledWith('tab-future');
  });
});
