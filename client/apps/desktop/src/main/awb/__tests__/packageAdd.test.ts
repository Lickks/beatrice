/**
 * 「添加」对话框 main 侧：扫本机已装的技能 / 插件、手动创建的 SKILL.md、URL 下载失败的提示。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../fsBridge.js', () => ({
  awbInstallPluginPackage: vi.fn(),
  awbInstallSkill: vi.fn(),
  awbInstallSkillPackage: vi.fn(),
}));

import { TeamHttpError } from '../../team/teamHttp.js';
import { buildSkillMd, fetchErrorText, listLocalPlugins, listLocalSkills } from '../packageAdd';

const homes: string[] = [];

function home(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-add-'));
  homes.push(root);
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return root;
}

afterEach(() => {
  for (const dir of homes.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe('listLocalSkills', () => {
  it('扫 .claude / .codex / .agents 三处，同名取先扫到的，点目录和没有 SKILL.md 的跳过', async () => {
    const h = home({
      '.claude/skills/review/SKILL.md': '---\nname: review\ndescription: "Review code"\n---\nbody',
      '.codex/skills/review/SKILL.md': '---\nname: review\ndescription: codex copy\n---\n',
      '.codex/skills/.system/foo/SKILL.md': '---\nname: foo\n---\n',
      '.agents/skills/notes/SKILL.md': 'no frontmatter',
      '.agents/skills/empty/README.md': 'x',
    });
    vi.stubEnv('CODEX_HOME', '');
    const list = await listLocalSkills(h);
    expect(list.map((s) => [s.name, s.description, s.source])).toEqual([
      ['notes', '', '~/.agents/skills'],
      ['review', 'Review code', '~/.claude/skills'],
    ]);
  });
});

describe('listLocalPlugins', () => {
  it('Claude 读 installed_plugins.json 的安装目录，名字和描述取 plugin.json', async () => {
    const h = home({
      '.claude/plugins/cache/mkt/fmt/1.0.0/.claude-plugin/plugin.json': '{"name":"fmt","description":"Format"}',
    });
    fs.writeFileSync(
      path.join(h, '.claude/plugins/installed_plugins.json'),
      JSON.stringify({
        version: 2,
        plugins: { 'fmt@mkt': [{ scope: 'user', installPath: path.join(h, '.claude/plugins/cache/mkt/fmt/1.0.0') }] },
      }),
    );
    expect(await listLocalPlugins('claude-code', h)).toEqual([
      { name: 'fmt', description: 'Format', path: path.join(h, '.claude/plugins/cache/mkt/fmt/1.0.0'), source: 'mkt' },
    ]);
    expect(await listLocalPlugins('codex', h)).toEqual([]);
  });

  it('Codex 扫 $CODEX_HOME/plugins/cache/<市场>/<插件>/<版本>，只认 .codex-plugin 清单', async () => {
    const h = home({
      'ch/plugins/cache/beatrice-local/lint/local/.codex-plugin/plugin.json': '{"name":"lint","description":"L"}',
      'ch/plugins/cache/beatrice-local/other/local/.claude-plugin/plugin.json': '{"name":"other"}',
    });
    vi.stubEnv('CODEX_HOME', path.join(h, 'ch'));
    const list = await listLocalPlugins('codex', h);
    expect(list.map((p) => [p.name, p.source])).toEqual([['lint', 'beatrice-local']]);
  });
});

describe('buildSkillMd', () => {
  it('头里写 name / description，正文里用户自己带的头被替换', () => {
    expect(buildSkillMd('code-review', 'Review\nPRs', '---\nname: x\n---\n## Steps')).toBe(
      '---\nname: "code-review"\ndescription: "Review PRs"\n---\n\n## Steps',
    );
  });
});

describe('fetchErrorText', () => {
  it('控制面的错误码换成用户看得懂的话，链接指错时保留服务端原话', () => {
    expect(fetchErrorText(new TeamHttpError('x', 'team_skill_import_unsupported', 400), 'plugin')).toBe(
      '插件只支持 github.com 上的插件文件夹链接。',
    );
    expect(fetchErrorText(new TeamHttpError('acme/kit has 2 skills', 'team_skill_import_invalid', 400), 'skill')).toBe(
      '这个链接没有指向单个Skill：acme/kit has 2 skills',
    );
    expect(fetchErrorText(new Error('boom'), 'skill')).toBe('boom');
  });
});
