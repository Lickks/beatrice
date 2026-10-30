import { describe, expect, it } from 'vitest';

import { draftPayload, EMPTY_DRAFT } from '../types';

describe('draftPayload', () => {
  it('描述去首尾空白；只填了一半的开场建议不提交', () => {
    const payload = draftPayload({
      ...EMPTY_DRAFT,
      name: ' Ada ',
      description: '  写代码  ',
      starters: [
        { label: ' 总结 ', prompt: ' 总结今天 ' },
        { label: '只有标题', prompt: '' },
        { label: '', prompt: '只有内容' },
        { label: '', prompt: '' },
      ],
    });
    expect(payload.name).toBe('Ada');
    expect(payload.description).toBe('写代码');
    expect(payload.starters).toEqual([{ label: '总结', prompt: '总结今天' }]);
  });
});
