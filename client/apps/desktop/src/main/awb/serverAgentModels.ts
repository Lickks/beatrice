import { parseAwbRemoteCatalog, type AwbCatalogAgent, type AwbModelDescriptor } from '../../shared/awbRemoteCatalog.js';

import { createAwbNodeClient } from './controlPlane.js';
import { recordAwbModelCatalog } from './modelCatalogSnapshot.js';

/** Server 上该引擎当下可选的模型（含 effort 档位）；读不到目录时抛错，由调用方报给用户。 */
export async function fetchAwbAgentModels(agent: AwbCatalogAgent): Promise<AwbModelDescriptor[]> {
  const caps = await createAwbNodeClient().rpc('agent_capabilities', { agent });
  recordAwbModelCatalog(caps, agent);
  return parseAwbRemoteCatalog(caps, agent).capabilities.availableModels;
}
