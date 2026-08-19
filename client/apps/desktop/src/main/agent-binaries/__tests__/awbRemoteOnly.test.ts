import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';

const appMocks = vi.hoisted(() => ({
  isPackaged: false,
  userData: '',
}));

vi.mock('electron', () => ({
  app: {
    get isPackaged() {
      return appMocks.isPackaged;
    },
    getPath: (name: string) => {
      if (name === 'userData') return appMocks.userData;
      return appMocks.userData;
    },
  },
  BrowserWindow: {
    getAllWindows: () => [],
  },
}));

vi.mock('../factory.js', () => ({
  createBinaryProvisioner: () => {
    throw new Error('createBinaryProvisioner should not run in AWB product mode');
  },
}));

vi.mock('../dev-fallback.js', () => ({
  findDevBinary: () => null,
}));

vi.mock('../linux-runtime-fallback.js', () => ({
  findCachedLinuxRuntimeFallbackBinary: () => null,
  prepareLinuxRuntimeFallback: async () => {
    throw new Error('linux fallback should not run in AWB product mode');
  },
}));

describe('AWB remote-only agent binaries', () => {
  const prev = {
    AWB_PRODUCT_MODE: process.env.AWB_PRODUCT_MODE,
    CINDY_AWB_PRODUCT: process.env.CINDY_AWB_PRODUCT,
  };

  beforeEach(() => {
    process.env.AWB_PRODUCT_MODE = '1';
    delete process.env.CINDY_AWB_PRODUCT;
    appMocks.isPackaged = true;
    appMocks.userData = path.join(process.cwd(), 'tmp-awb-agent-binaries');
    vi.resetModules();
  });

  afterEach(() => {
    if (prev.AWB_PRODUCT_MODE === undefined) delete process.env.AWB_PRODUCT_MODE;
    else process.env.AWB_PRODUCT_MODE = prev.AWB_PRODUCT_MODE;
    if (prev.CINDY_AWB_PRODUCT === undefined) delete process.env.CINDY_AWB_PRODUCT;
    else process.env.CINDY_AWB_PRODUCT = prev.CINDY_AWB_PRODUCT;
  });

  it('does not download local agents and returns a remote-only placeholder', async () => {
    const { peekNeedsDownload, prepare, getReadyBinaryPath } = await import('../index.js');
    await expect(peekNeedsDownload('claude-code')).resolves.toBe(false);
    const result = await prepare('claude-code');
    expect(result.ready).toBe(true);
    expect(result.downloaded).toBe(false);
    expect(result.path).toContain('awb-remote-only');
    expect(getReadyBinaryPath('claude-code')).toBe(result.path);
  });
});
