import { describe, expect, it } from 'vitest';
import { quotaRejectionMessage } from './quota-rejection.js';

describe('quotaRejectionMessage', () => {
  it('剥掉两个引擎各自包在外面的内部码，只留给用户看的提示', () => {
    const hint = '本档 token 额度已用完（403 / 400），19:39 重置，请等待额度重置或联系管理员调整上限';
    expect(quotaRejectionMessage(`RpcClientError: [QUOTA_EXCEEDED] ${hint}`)).toBe(hint);
    expect(quotaRejectionMessage(`Error: [QUOTA_EXCEEDED] ${hint}`)).toBe(hint);
  });

  it('不是额度拒发返回 null', () => {
    expect(quotaRejectionMessage('RemoteQuery is closed')).toBeNull();
    expect(quotaRejectionMessage('[QUOTA_EXCEEDED] ')).toBeNull();
  });
});
