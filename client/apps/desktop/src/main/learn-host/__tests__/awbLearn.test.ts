/**
 * awbLearn 适配层单测 —— Server 路径构造与纯逻辑部分。
 */
import { describe, expect, it } from 'vitest';

import {
  AWB_LEARN_DIR,
  awbLearnServerDir,
  awbLearnTarget,
  awbLearnWorkdir,
} from '../awbLearn.js';

describe('awbLearnTarget', () => {
  it('parses plain workspace', () => {
    expect(awbLearnTarget('awb://demo')).toEqual({ workspace: 'demo', rel: '' });
  });
  it('parses worktree workdir', () => {
    expect(awbLearnTarget('awb://demo/.cindy-worktrees/alpha')).toEqual({
      workspace: 'demo',
      rel: '.cindy-worktrees/alpha',
    });
  });
});

describe('awbLearnServerDir / awbLearnWorkdir', () => {
  it('plain workspace server dir under .awb-learn/<runId>', () => {
    const target = awbLearnTarget('awb://demo');
    expect(awbLearnServerDir(target, 'run-1')).toBe(`${AWB_LEARN_DIR}/run-1`);
    expect(awbLearnWorkdir(target, 'run-1')).toBe('awb://demo/.awb-learn/run-1');
  });
  it('worktree prefixes the managed dir', () => {
    const target = awbLearnTarget('awb://demo/.cindy-worktrees/alpha');
    expect(awbLearnServerDir(target, 'run-1')).toBe(
      '.cindy-worktrees/alpha/.awb-learn/run-1',
    );
    expect(awbLearnWorkdir(target, 'run-1')).toBe(
      'awb://demo/.cindy-worktrees/alpha/.awb-learn/run-1',
    );
  });
});
