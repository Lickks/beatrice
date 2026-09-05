/**
 * modelCatalogSnapshot 按 agent 分 key 的回归:codex 与 claude-code 各自的目录
 * 互不覆盖 —— 曾经的裸全局变量会让后到的回包盖掉先到的,对错 agent 的目录做
 * 「是否在目录里」判断,把还能用的模型换掉。
 */
import { beforeEach, describe, expect, it } from 'vitest';

import {
  extractAwbModelIds,
  getAwbModelIdsSnapshot,
  recordAwbModelCatalog,
  resetAwbModelCatalogSnapshot,
} from '../modelCatalogSnapshot.js';

describe('modelCatalogSnapshot', () => {
  beforeEach(() => {
    resetAwbModelCatalogSnapshot();
  });

  it('extracts ordered ids from models[] and dedupes', () => {
    expect(
      extractAwbModelIds({ models: [{ id: 'a' }, 'b', { id: 'a' }, { id: ' c ' }] }),
    ).toEqual(['a', 'b', 'c']);
  });

  it('returns [] for missing / malformed payloads', () => {
    expect(extractAwbModelIds(null)).toEqual([]);
    expect(extractAwbModelIds({})).toEqual([]);
    expect(extractAwbModelIds({ models: 'nope' })).toEqual([]);
  });

  it('keeps codex and claude-code snapshots independent', () => {
    recordAwbModelCatalog({ models: [{ id: 'claude-sonnet-4-6' }] }, 'claude-code');
    recordAwbModelCatalog({ models: [{ id: 'gpt-5-codex' }] }, 'codex');

    expect(getAwbModelIdsSnapshot('claude-code')).toEqual(['claude-sonnet-4-6']);
    expect(getAwbModelIdsSnapshot('codex')).toEqual(['gpt-5-codex']);
    // codex 回包不会把 claude-code 的目录覆盖掉,反之亦然。
    recordAwbModelCatalog({ models: [{ id: 'gpt-5.5-codex' }] }, 'codex');
    expect(getAwbModelIdsSnapshot('claude-code')).toEqual(['claude-sonnet-4-6']);
    expect(getAwbModelIdsSnapshot('codex')).toEqual(['gpt-5.5-codex']);
  });

  it('defaults both write and read to claude-code when agent is omitted', () => {
    // maker-host/awb-cc.ts 的 model_list 请求本来就只服务 Claude Code,不带 agent 参数。
    recordAwbModelCatalog({ models: [{ id: 'claude-sonnet-4-6' }] });
    expect(getAwbModelIdsSnapshot()).toEqual(['claude-sonnet-4-6']);
    expect(getAwbModelIdsSnapshot('codex')).toBeNull();
  });

  it('never writes under pi (no static AWB catalog for it) and reads null', () => {
    recordAwbModelCatalog({ models: [{ id: 'claude-sonnet-4-6' }] }, 'claude-code');
    expect(getAwbModelIdsSnapshot('pi')).toBeNull();
  });

  it('an empty catalog does not clobber a previously known one', () => {
    recordAwbModelCatalog({ models: [{ id: 'gpt-5-codex' }] }, 'codex');
    recordAwbModelCatalog({ models: [] }, 'codex');
    expect(getAwbModelIdsSnapshot('codex')).toEqual(['gpt-5-codex']);
  });

  it('resetAwbModelCatalogSnapshot clears every agent', () => {
    recordAwbModelCatalog({ models: [{ id: 'claude-sonnet-4-6' }] }, 'claude-code');
    recordAwbModelCatalog({ models: [{ id: 'gpt-5-codex' }] }, 'codex');
    resetAwbModelCatalogSnapshot();
    expect(getAwbModelIdsSnapshot('claude-code')).toBeNull();
    expect(getAwbModelIdsSnapshot('codex')).toBeNull();
  });
});
