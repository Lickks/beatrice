import { describe, expect, it } from 'vitest';

import { buildSettingsDocs, searchSettings } from '../pages/settings/searchIndex';

const ZH: Record<string, string> = {
  'team:settings.general': '通用',
  'team:settings.profile': '个人资料',
  'team:settings.members': '成员',
  'teamSpaces:general.name': '名称',
  'teamSpaces:general.slug': '短标识',
  'teamSpaces:general.slugHint': '用在链接里的标识。',
  'teamSpaces:profile.timezone': '时区',
  'teamSpaces:profile.timezoneHint': '用于唤醒时间和用量按天统计。',
  'teamSpaces:profile.identity': '名字和头像',
  'teamSpaces:profile.about': '关于你',
  'teamSpaces:members.addTitle': '添加成员',
};
const docs = buildSettingsDocs((k) => ZH[k] ?? k, ['general', 'members', 'profile']);
const ids = (q: string) => searchSettings(docs, q).map((d) => d.id);

describe('设置搜索', () => {
  it('每个分区一条，有行锚点的设置行再各一条；没装的分区不进索引', () => {
    expect(docs.map((d) => d.id)).toContain('profile#timezone');
    expect(docs.map((d) => d.id)).toContain('general');
    expect(buildSettingsDocs((k) => k, ['labels']).map((d) => d.id)).toEqual(['labels']);
  });

  it('名称包含搜索词命中，名称命中的排在只命中说明的前面', () => {
    expect(ids('时区')[0]).toBe('profile#timezone');
    expect(ids('按天')).toEqual(['profile#timezone']);
    expect(ids('成员')).toEqual(['members', 'members#add']);
  });

  it('拼音命中：全拼、首字母、混拼', () => {
    expect(ids('shiqu')[0]).toBe('profile#timezone');
    expect(ids('sq')[0]).toBe('profile#timezone');
    expect(ids('guanyuni')).toEqual(['profile#about']);
  });

  it('搜某个分区名也带出它下面的设置行；空搜索词、乱码没有结果', () => {
    expect(ids('个人资料')).toEqual(['profile', 'profile#identity', 'profile#about', 'profile#timezone']);
    expect(ids('  ')).toEqual([]);
    expect(ids('zzzz')).toEqual([]);
  });
});
