// @vitest-environment jsdom
// Copyright 2026 Lixiang Zhuo and the Beatrice contributors
// SPDX-License-Identifier: Apache-2.0
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { MarkdownRenderer } from '../MarkdownRenderer';

vi.mock('@/hooks/useReducedMotion', () => ({ useReducedMotion: () => false }));
vi.mock('@/hooks/useStreamFadePreference', () => ({ useStreamFadeEnabled: () => true }));

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  document.getSelection()?.removeAllRanges();
  cleanup();
  vi.useRealTimers();
});

it('bounds the animated tail of a large batch and releases it after completion', () => {
  const prefix = Array.from({ length: 70 }, () => 'These words should be readable immediately.').join('\n\n');
  const content = `${prefix}\n\nThe latest words still fade in.`;
  const { container, rerender } = render(<MarkdownRenderer content={content} workingDir="" isStreaming />);
  const words = () => Array.from(container.querySelectorAll('[data-wf-key]'));
  expect(container.textContent).toContain('These words should be readable immediately.');
  expect(container.textContent).toContain('The latest words still fade in.');
  expect(words().length).toBeGreaterThan(0);
  expect(words().length).toBeLessThan(100);

  const range = document.createRange();
  range.selectNodeContents(words().at(-1)!);
  document.getSelection()!.addRange(range);
  rerender(<MarkdownRenderer content={content} workingDir="" />);
  act(() => vi.advanceTimersByTime(2_000));
  expect(words().length).toBeGreaterThan(0);

  document.getSelection()!.removeAllRanges();
  act(() => document.dispatchEvent(new Event('selectionchange')));
  expect(words()).toHaveLength(0);
  expect(container.textContent).toContain('The latest words still fade in.');
});

it('retains the rendered prefix while the open code fence grows', () => {
  const prefix = 'Stable words above.\n\n```typescript\nconst stable = true;\n```\n\n';
  const tail = '```typescript\nconst growing = ';
  const { container, rerender } = render(
    <MarkdownRenderer content={prefix + tail} workingDir="" isStreaming />,
  );
  const paragraph = container.querySelector('p [data-wf-key]');
  const code = container.querySelector('pre');
  expect(paragraph).not.toBeNull();
  expect(code).not.toBeNull();
  rerender(<MarkdownRenderer content={prefix + tail + '123;'} workingDir="" isStreaming />);
  act(() => vi.advanceTimersByTime(110));
  expect(container.textContent).toContain('const growing = 123;');
  expect(container.querySelector('p [data-wf-key]')).toBe(paragraph);
  expect(container.querySelector('pre')).toBe(code);
});
