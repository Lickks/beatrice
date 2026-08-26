import { describe, expect, it } from 'vitest';

import { isReadOnlyBashCommand } from '../turn-change-bash.js';

describe('isReadOnlyBashCommand', () => {
  it('放行纯读命令', () => {
    for (const command of [
      'ls -la',
      'git status',
      'git --no-pager diff HEAD',
      'grep -rn foo src/',
      'cat package.json | head -20',
      'cd client && ls',
      'find . -name "*.ts"',
    ]) {
      expect(isReadOnlyBashCommand(command), command).toBe(true);
    }
  });

  it('会写文件的命令一律降级', () => {
    for (const command of [
      'echo hi > out.txt',
      'ls >> log.txt',
      'cat a.txt | tee b.txt',
      'sed -i s/a/b/ f.ts',
      'git checkout .',
      'git commit -m x',
      'rm -rf dist',
      'mv a b',
      'pnpm build',
      'python fix.py',
      'ls `rm -rf x`',
      'echo $(rm -rf x)',
      'git status && rm x',
    ]) {
      expect(isReadOnlyBashCommand(command), command).toBe(false);
    }
  });

  it('认不出的输入按会写处理', () => {
    expect(isReadOnlyBashCommand(undefined)).toBe(false);
    expect(isReadOnlyBashCommand(123)).toBe(false);
    expect(isReadOnlyBashCommand('  ')).toBe(false);
    expect(isReadOnlyBashCommand('mystery-tool --go')).toBe(false);
  });
});
