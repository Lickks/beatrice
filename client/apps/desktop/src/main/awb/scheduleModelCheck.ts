/**
 * 自动化任务（MCP schedule_create / schedule_update）的模型校验：模型必须在该引擎的
 * Server 模型目录里。agent 在对话里建任务时模型名是它自己填的，没有这道检查就会给 Codex
 * 任务配上 Claude 的模型、或配上已下架的模型，到点才被悄悄换掉。
 *
 * 读目录失败时退回上次已知快照；两者都没有（没登录 AWB、目录还没读到过）就放行 ——
 * 不知道的时候不拦。
 */

import type { AgentKind } from '@cindy/maker-core';

import { createAwbNodeClient } from './controlPlane.js';
import { extractAwbModelIds, getAwbModelIdsSnapshot, recordAwbModelCatalog } from './modelCatalogSnapshot.js';

export async function checkAwbScheduleModel(agentKind: string, model: string): Promise<string | null> {
  if (agentKind !== 'claude-code' && agentKind !== 'codex') return null;
  const agent = agentKind as AgentKind;
  let ids: string[] | null;
  try {
    const caps = await createAwbNodeClient().rpc('agent_capabilities', { agent });
    recordAwbModelCatalog(caps, agent);
    ids = extractAwbModelIds(caps);
  } catch {
    ids = getAwbModelIdsSnapshot(agent);
  }
  if (!ids || ids.length === 0) return null;
  const bare = model.endsWith('[1m]') ? model.slice(0, -'[1m]'.length) : model;
  if (ids.includes(model) || ids.includes(bare)) return null;
  return `模型 ${model} 不在 ${agentKind} 引擎可用的模型里，可选：${ids.join(', ')}。改用其中一个，或不传 model 用默认模型`;
}
