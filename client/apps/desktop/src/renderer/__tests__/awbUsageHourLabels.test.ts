import { describe, expect, it } from 'vitest';

import {
  formatAxisDay,
  formatDayLabel,
  isHourKey,
} from '../components/settings/AwbUsageSection';

describe('awb usage hour buckets', () => {
  it('区分小时桶与日桶', () => {
    expect(isHourKey('2026-08-28 09')).toBe(true);
    expect(isHourKey('2026-08-28')).toBe(false);
  });

  it('小时桶轴标签只显示小时', () => {
    expect(formatAxisDay('2026-08-28 09', 'zh-CN')).toBe('9时');
    expect(formatAxisDay('2026-08-28 09', 'en')).toBe('09:00');
    expect(formatAxisDay('2026-08-28', 'en')).toBe('8/28');
  });

  it('小时桶 tooltip 带日期和小时', () => {
    expect(formatDayLabel('2026-08-28 09', 'zh-CN')).toBe('8月28日 9时');
    expect(formatDayLabel('2026-08-28 09', 'en')).toBe('8/28 09:00');
    expect(formatDayLabel('2026-08-28', 'zh-CN')).toBe('8月28日');
  });
});
