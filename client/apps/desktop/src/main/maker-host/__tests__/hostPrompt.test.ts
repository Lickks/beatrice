import { afterEach, describe, expect, it, vi } from 'vitest';

describe('resolveHostIdentityPrompt', () => {
  afterEach(() => {
    delete process.env.AWB_PRODUCT_MODE;
    delete process.env.CINDY_AWB_PRODUCT;
    vi.resetModules();
  });

  it('product mode only says Beatrice', async () => {
    process.env.AWB_PRODUCT_MODE = '1';
    vi.resetModules();
    const { resolveHostIdentityPrompt, resolveHostBasePrompt } = await import('../host-prompt.js');
    expect(resolveHostIdentityPrompt()).toBe('You are Beatrice.');
    const base = resolveHostBasePrompt();
    expect(base.startsWith('You are Beatrice.\n\n## Access policy')).toBe(true);
    expect(base).not.toContain('open-source AI assistant');
    expect(base).not.toContain('makecindy/cindy');
  });

  it('non-product mode keeps Cindy source identity', async () => {
    process.env.AWB_PRODUCT_MODE = '0';
    vi.resetModules();
    const { resolveHostIdentityPrompt, resolveHostBasePrompt } = await import('../host-prompt.js');
    expect(resolveHostIdentityPrompt()).toContain('You are Beatrice, an open-source AI assistant.');
    expect(resolveHostIdentityPrompt()).toContain('https://github.com/makecindy/cindy');
    expect(resolveHostBasePrompt()).toContain('## Access policy');
  });
});
