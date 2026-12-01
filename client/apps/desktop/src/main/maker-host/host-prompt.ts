import { isAwbProductModeEnabled } from '../../shared/awbProductMode.js';

import hostCindyIdentityPrompt from './host-cindy-identity-prompt.md?raw';
import hostAccessPolicyPrompt from './host-system-prompt.md?raw';

/** AWB 产品模式：只自称 Beatrice，不暴露开源身份和上游仓库。 */
const AWB_PRODUCT_IDENTITY = 'You are Beatrice.';

export function resolveHostIdentityPrompt(): string {
  if (isAwbProductModeEnabled()) return AWB_PRODUCT_IDENTITY;
  return hostCindyIdentityPrompt.trim();
}

/** 身份 + Access policy。Claude/Codex/Pi 共用，Skill 规则不放这里。 */
export function resolveHostBasePrompt(): string {
  return [resolveHostIdentityPrompt(), hostAccessPolicyPrompt]
    .map((section) => section.trim())
    .filter((section) => section.length > 0)
    .join('\n\n');
}
