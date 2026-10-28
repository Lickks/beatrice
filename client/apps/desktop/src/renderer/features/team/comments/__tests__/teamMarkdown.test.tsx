// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { TeamMarkdown } from '../../issues/mentions';

describe('TeamMarkdown (real MarkdownRenderer)', () => {
  it('renders structured mentions as chips and leaves escaped annotation quotes as text', () => {
    render(
      <TeamMarkdown content={'> &#91;@Eve&#93;&#40;mention&#58;//employee/e1&#41;\n\nnote\n\n---\n\nping [@Eve](mention://employee/e1) and [ACM-2](mention://issue/i2)'} />,
    );
    const chips = [...document.querySelectorAll('[data-mention]')].map((el) => `${el.getAttribute('data-mention')}:${el.textContent}`);
    expect(chips).toEqual(['employee:@Eve', 'issue:ACM-2']);
    expect(screen.getByText('[@Eve](mention://employee/e1)')).toBeTruthy();
    expect(document.querySelector('hr')).toBeTruthy();
  });

  it('shows a single newline as a line break (old plain-text multi-line messages keep their lines); code is untouched', () => {
    const { container } = render(<TeamMarkdown content={'第一行\n第二行\n\n```\na\nb\n```\n\n`x`'} />);
    const p = container.querySelector('p') as HTMLElement;
    expect(p.querySelectorAll('br')).toHaveLength(1);
    expect(p.textContent?.replace(/\s/g, '')).toBe('第一行第二行');
    const code = container.querySelector('pre');
    expect(code?.querySelector('br')).toBeNull();
    expect(code?.textContent).toContain('a\nb');
  });
});
