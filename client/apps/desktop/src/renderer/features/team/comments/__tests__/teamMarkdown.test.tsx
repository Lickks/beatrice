// @vitest-environment jsdom
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('../../api', async (orig) => {
  const m = await orig<typeof import('../../api')>();
  return { ...m, teamApi: { ...m.teamApi, get: vi.fn().mockResolvedValue([]) } };
});
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { IssueCatalogProvider } from '../../issues/catalog';
import { TeamMarkdown } from '../../issues/mentions';

describe('TeamMarkdown (real MarkdownRenderer)', () => {
  it('renders structured mentions as chips and leaves escaped annotation quotes as text', () => {
    render(
      <IssueCatalogProvider spaceId="s1"><TeamMarkdown content={'> &#91;@Eve&#93;&#40;mention&#58;//employee/e1&#41;\n\nnote\n\n---\n\nping [@Eve](mention://employee/e1) and [ACM-2](mention://issue/i2)'} /></IssueCatalogProvider>,
    );
    const chips = [...document.querySelectorAll('[data-mention]')].map((el) => `${el.getAttribute('data-mention')}:${el.textContent}`);
    expect(chips).toEqual(['employee:@Eve', 'issue:ACM-2']);
    expect(screen.getByText('[@Eve](mention://employee/e1)')).toBeTruthy();
    expect(document.querySelector('hr')).toBeTruthy();
  });

  it('shows a single newline as a line break (old plain-text multi-line messages keep their lines); code is untouched', () => {
    const { container } = render(<IssueCatalogProvider spaceId="s1"><TeamMarkdown content={'第一行\n第二行\n\n```\na\nb\n```\n\n`x`'} /></IssueCatalogProvider>);
    const p = container.querySelector('p') as HTMLElement;
    expect(p.querySelectorAll('br')).toHaveLength(1);
    expect(p.textContent?.replace(/\s/g, '')).toBe('第一行第二行');
    const code = container.querySelector('pre');
    expect(code?.querySelector('br')).toBeNull();
    expect(code?.textContent).toContain('a\nb');
  });
});

describe('评论里的表格', () => {
  it('展开后可排序、筛选，复制为 CSV / Markdown', () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const table = '| 名称 | 数量 |\n| --- | --- |\n| acc-b | 10 |\n| acc-a | 9 |\n| acc-c |  |\n| acc-d | 2 |';
    render(<IssueCatalogProvider spaceId="s1"><TeamMarkdown content={table} /></IssueCatalogProvider>);
    fireEvent.click(screen.getByLabelText('chat.markdownTable.expand'));
    const dialog = screen.getByRole('dialog');
    const names = () => within(dialog).getAllByRole('row').slice(1).map((r) => r.children[1].textContent);
    expect(names()).toEqual(['acc-b', 'acc-a', 'acc-c', 'acc-d']);
    fireEvent.click(within(dialog).getByText('数量'));
    expect(names()).toEqual(['acc-d', 'acc-a', 'acc-b', 'acc-c']);
    fireEvent.change(within(dialog).getByRole('searchbox'), { target: { value: 'ACC-A' } });
    expect(names()).toEqual(['acc-a']);
    fireEvent.click(within(dialog).getByLabelText('chat.markdownTable.clearFilter'));
    expect(names()).toHaveLength(4);
    fireEvent.click(within(dialog).getByText('chat.markdownTable.copyCsv'));
    expect(writeText.mock.calls.at(-1)?.[0]).toContain('acc-b,10');
    fireEvent.click(within(dialog).getByText('chat.markdownTable.copyMarkdown'));
    expect(writeText.mock.calls.at(-1)?.[0]).toContain('| acc-b | 10 |');
  });
});
