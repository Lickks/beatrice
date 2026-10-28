// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
}));
vi.mock('../catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({ actorName: (_t: string, id: string) => ({ u1: 'Alice', u2: 'Bob' })[id] ?? '' }),
}));

import { EmojiPicker, QUICK_EMOJI, Reactions } from '../detail/Reactions';
import { searchEmoji } from '../detail/emojiData';

afterEach(cleanup);

const open = (onPick: (e: string) => void) => {
  render(<EmojiPicker onPick={onPick} trigger={<button type="button">add</button>} />);
  fireEvent.click(screen.getByText('add'));
};

describe('表情选择器', () => {
  it('先给 8 个常用表情，点一个就选中并关掉', () => {
    const onPick = vi.fn();
    open(onPick);
    expect(QUICK_EMOJI).toHaveLength(8);
    for (const e of QUICK_EMOJI) expect(screen.getByRole('button', { name: e, exact: true })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '✅', exact: true }));
    expect(onPick).toHaveBeenCalledWith('✅');
    expect(screen.queryByText('emoji.more')).toBeNull();
  });

  it('「更多表情…」展开全量分组网格，能按中英文关键词搜索', () => {
    const onPick = vi.fn();
    open(onPick);
    fireEvent.click(screen.getByText('emoji.more'));
    expect(document.querySelector('[data-emoji-full]')).toBeTruthy();
    expect(screen.getByText('emoji.group.smileys')).toBeTruthy();
    expect(screen.getByRole('button', { name: '🐶', exact: true })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('emoji.search'), { target: { value: '火箭' } });
    expect(screen.queryByRole('button', { name: '🐶', exact: true })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '🚀', exact: true }));
    expect(onPick).toHaveBeenCalledWith('🚀');
  });

  it('搜不到时给提示；同一个表情搜索结果只出现一次', () => {
    open(vi.fn());
    fireEvent.click(screen.getByText('emoji.more'));
    fireEvent.change(screen.getByLabelText('emoji.search'), { target: { value: 'zzzzqq' } });
    expect(screen.getByText('emoji.none')).toBeTruthy();
    const all = searchEmoji('heart');
    expect(new Set(all.map((e) => e.emoji)).size).toBe(all.length);
  });
});

describe('谁点的表情', () => {
  it('同一表情按人合并计数，名字走 Tooltip 而不是原生 title', () => {
    render(
      <Reactions
        meId="u1"
        onToggle={() => {}}
        reactions={[
          { id: 'a', emoji: '👍', actor_type: 'member', actor_id: 'u1' },
          { id: 'b', emoji: '👍', actor_type: 'member', actor_id: 'u2' },
        ] as never}
      />,
    );
    const chip = screen.getByRole('button', { name: /👍\s*2/ });
    expect(chip.getAttribute('aria-pressed')).toBe('true');
    expect(chip.hasAttribute('title')).toBe(false);
  });
});
