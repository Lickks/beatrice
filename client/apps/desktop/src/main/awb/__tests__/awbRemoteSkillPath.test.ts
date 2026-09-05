/**
 * isAwbSharedAgentsSkillPath —— `.agents/skills` 是 Claude 与 Codex 共享的 skill
 * 目录(Server 端 `list_claude_skills` 同时扫描 `.claude/skills` 与
 * `.agents/skills`;`skill_install_package` 会在 `.agents/skills/<name>` 建符号
 * 链接指回 `.claude/skills/<name>`)。命中即代表 Codex 也读得到。
 */
import { describe, expect, it } from 'vitest';

import { isAwbSharedAgentsSkillPath } from '../fsBridge';

describe('isAwbSharedAgentsSkillPath', () => {
  it('matches an .agents/skills path (zip-installed, shared with codex)', () => {
    expect(
      isAwbSharedAgentsSkillPath('/data/operators/bob/home/.agents/skills/my-skill/SKILL.md'),
    ).toBe(true);
  });

  it('does not match a .claude/skills-only path (text install, claude-only)', () => {
    expect(
      isAwbSharedAgentsSkillPath('/data/operators/bob/home/.claude/skills/my-skill/SKILL.md'),
    ).toBe(false);
  });

  it('does not match .claude/commands (Server never scans .agents/commands)', () => {
    expect(
      isAwbSharedAgentsSkillPath('/data/operators/bob/home/.claude/commands/my-command.md'),
    ).toBe(false);
  });

  it('handles backslashes and missing paths', () => {
    expect(
      isAwbSharedAgentsSkillPath('C:\\ops\\bob\\home\\.agents\\skills\\my-skill\\SKILL.md'),
    ).toBe(true);
    expect(isAwbSharedAgentsSkillPath(undefined)).toBe(false);
    expect(isAwbSharedAgentsSkillPath(null)).toBe(false);
  });
});
