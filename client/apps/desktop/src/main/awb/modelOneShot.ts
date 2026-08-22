/**
 * AWB model_oneshot RPC adapter.
 *
 * In AWB mode the desktop holds no model credentials — chat runs through
 * cc-mgr on the Server — so assistive one-shot calls (提交信息生成) are made
 * Server-side and billed to the operator there.
 */

import { getAwbClientOrThrow } from './fsBridge.js';

export interface AwbOneShotRequest {
  prompt: string;
  maxTokens?: number;
  model?: string;
}

export async function awbModelOneShot(request: AwbOneShotRequest): Promise<string | null> {
  const client = getAwbClientOrThrow();
  const res = await client.rpc<{ text?: string }>('model_oneshot', {
    prompt: request.prompt,
    ...(request.maxTokens === undefined ? {} : { max_tokens: request.maxTokens }),
    ...(request.model === undefined ? {} : { model: request.model }),
  });
  const text = typeof res?.text === 'string' ? res.text.trim() : '';
  return text || null;
}
