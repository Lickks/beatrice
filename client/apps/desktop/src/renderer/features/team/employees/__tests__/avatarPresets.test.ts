import { describe, expect, it } from 'vitest';

import { AVATAR_PRESETS, avatarFallback, randomAvatar } from '../EmployeeAvatar';

describe('数字员工预设头像库', () => {
  it('收录两套 24 张图（海猫 11 + 命运石之门 13），每张都解析成图片地址', () => {
    expect(Object.keys(AVATAR_PRESETS)).toHaveLength(24);
    expect(AVATAR_PRESETS.battler).toMatch(/\.webp$/);
    expect(AVATAR_PRESETS.kurisu).toMatch(/\.webp$/);
  });

  it('兜底和随机都只落在库内的 key 上', () => {
    for (const name of ['acc-ux-前端助手', '数字员工', '']) {
      expect(AVATAR_PRESETS[avatarFallback(name)]).toBeTruthy();
    }
    const picked = randomAvatar().slice('icon:'.length);
    expect(AVATAR_PRESETS[picked]).toBeTruthy();
  });
});
