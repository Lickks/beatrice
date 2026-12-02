/**
 * deepLinkSchemes:多 scheme(beatrice 主 + 历史 cindy / xdt-maker)收敛单点的行为契约。
 * 生成一律主 scheme;解析全部 scheme 都认;切片按实际命中前缀长度。
 */
// Modified by the Beatrice project.

import { describe, expect, it } from 'vitest';

import {
  DEEP_LINK_PRIMARY_SCHEME,
  DEEP_LINK_SCHEMES,
  DEEP_LINK_SCHEME_RE_GROUP,
  DEEP_LINK_URL_PREFIX,
  DEEP_LINK_URL_PREFIXES,
  buildDeepLink,
  hasDeepLinkPathPrefix,
  isDeepLinkProtocol,
  isDeepLinkUrl,
  matchDeepLinkPrefix,
  stripDeepLinkPathPrefix,
  textContainsDeepLink,
} from '../deepLinkSchemes';

describe('deepLinkSchemes constants', () => {
  it('primary scheme is beatrice and the legacy schemes stay recognized', () => {
    expect(DEEP_LINK_PRIMARY_SCHEME).toBe('beatrice');
    expect(DEEP_LINK_SCHEMES[0]).toBe('beatrice');
    expect(DEEP_LINK_SCHEMES).toContain('cindy');
    expect(DEEP_LINK_SCHEMES).toContain('xdt-maker');
    expect(DEEP_LINK_URL_PREFIX).toBe('beatrice://');
    expect(DEEP_LINK_URL_PREFIXES).toContain('cindy://');
    expect(DEEP_LINK_URL_PREFIXES).toContain('xdt-maker://');
  });

  it('regex scheme group matches every registered scheme', () => {
    const re = new RegExp(`^${DEEP_LINK_SCHEME_RE_GROUP}$`);
    for (const scheme of DEEP_LINK_SCHEMES) {
      expect(re.test(scheme)).toBe(true);
    }
    expect(re.test('http')).toBe(false);
  });
});

describe('matchDeepLinkPrefix / isDeepLinkUrl', () => {
  it('matches the primary prefix and every legacy prefix', () => {
    expect(matchDeepLinkPrefix('beatrice://session/a')).toBe('beatrice://');
    expect(matchDeepLinkPrefix('cindy://session/a')).toBe('cindy://');
    expect(matchDeepLinkPrefix('xdt-maker://session/a')).toBe('xdt-maker://');
    expect(isDeepLinkUrl('beatrice://project/x')).toBe(true);
    expect(isDeepLinkUrl('cindy://project/x')).toBe(true);
    expect(isDeepLinkUrl('xdt-maker://project/x')).toBe(true);
  });

  it('rejects other schemes, including in-process resource schemes', () => {
    expect(matchDeepLinkPrefix('https://example.com')).toBeNull();
    expect(matchDeepLinkPrefix('xdt-image://blobs/x.png')).toBeNull();
    expect(matchDeepLinkPrefix('cindy-media://blobs/x.png')).toBeNull();
    expect(isDeepLinkUrl('')).toBe(false);
  });
});

describe('isDeepLinkProtocol', () => {
  it('accepts WHATWG URL.protocol values for the deep-link schemes only', () => {
    expect(isDeepLinkProtocol('beatrice:')).toBe(true);
    expect(isDeepLinkProtocol('cindy:')).toBe(true);
    expect(isDeepLinkProtocol('xdt-maker:')).toBe(true);
    expect(isDeepLinkProtocol('https:')).toBe(false);
    expect(isDeepLinkProtocol('beatrice')).toBe(false); // 必须带冒号
  });
});

describe('textContainsDeepLink', () => {
  it('detects any scheme anywhere in free text', () => {
    expect(textContainsDeepLink('见 beatrice://session/abc 这个任务')).toBe(true);
    expect(textContainsDeepLink('老链接 cindy://session/abc 仍可点')).toBe(true);
    expect(textContainsDeepLink('更老链接 xdt-maker://session/abc 仍可点')).toBe(true);
    expect(textContainsDeepLink('普通文本 https://example.com')).toBe(false);
  });
});

describe('stripDeepLinkPathPrefix / hasDeepLinkPathPrefix', () => {
  it('slices by the actually matched prefix length (schemes differ in length)', () => {
    expect(stripDeepLinkPathPrefix('beatrice://session/abc?m=1', 'session/')).toBe('abc?m=1');
    expect(stripDeepLinkPathPrefix('cindy://session/abc?m=1', 'session/')).toBe('abc?m=1');
    expect(stripDeepLinkPathPrefix('xdt-maker://session/abc?m=1', 'session/')).toBe('abc?m=1');
  });

  it('returns null on path-type mismatch and empty string on empty rest', () => {
    expect(stripDeepLinkPathPrefix('beatrice://project/x', 'session/')).toBeNull();
    expect(stripDeepLinkPathPrefix('https://x/session/a', 'session/')).toBeNull();
    expect(stripDeepLinkPathPrefix('beatrice://session/', 'session/')).toBe('');
    expect(hasDeepLinkPathPrefix('xdt-maker://session-card/a?wake=created', 'session-card/')).toBe(
      true,
    );
    expect(hasDeepLinkPathPrefix('beatrice://session/a', 'session-card/')).toBe(false);
  });
});

describe('buildDeepLink', () => {
  it('always generates with the primary scheme', () => {
    expect(buildDeepLink('session/abc')).toBe('beatrice://session/abc');
  });
});
