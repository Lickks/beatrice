/**
 * react-virtuoso 的测试替身：jsdom 没有布局，真 Virtuoso 只画 initialItemCount 条，断言「第 51 行在不在」没法写。
 * 这里把 data 全画出来（和 Virtuoso 一样给 itemContent 传 (index, item)、用 computeItemKey 做 key），
 * 窗口化本身由 virtualWindow.test.tsx 用真 Virtuoso 单独测。
 * 用法：测试文件里 `vi.mock('react-virtuoso', () => import('<相对路径>/virtuosoMock'))`。
 */
import { Fragment, type Key, type ReactNode } from 'react';

export function Virtuoso<T>({
  data = [],
  itemContent,
  computeItemKey,
  components,
}: {
  data?: T[];
  itemContent: (index: number, item: T) => ReactNode;
  computeItemKey?: (index: number, item: T) => Key;
  components?: { Footer?: () => ReactNode };
}) {
  return (
    <>
      {data.map((item, i) => (
        <Fragment key={computeItemKey?.(i, item) ?? i}>{itemContent(i, item)}</Fragment>
      ))}
      {components?.Footer && <components.Footer />}
    </>
  );
}
