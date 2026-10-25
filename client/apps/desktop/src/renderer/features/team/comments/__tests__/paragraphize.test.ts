import { describe, expect, it } from 'vitest';

import { paragraphize } from '../CommentEditor';

describe('paragraphize', () => {
  it('splits plain lines into paragraphs, keeps list items tight and ends the list at the next plain line', () => {
    const text = '需要：\n- 自我介绍\n- 作品\n设计：\n- 选字体\n准备好了就开 PR。';
    expect(paragraphize(text)).toBe('需要：\n- 自我介绍\n- 作品\n\n设计：\n- 选字体\n\n准备好了就开 PR。');
  });

  it('leaves fenced code and indented continuation lines alone', () => {
    const text = '跑：\n```\na\nb\n```\n然后\n  缩进';
    expect(paragraphize(text)).toBe('跑：\n\n```\na\nb\n```\n\n然后\n  缩进');
  });
});
