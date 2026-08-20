/**
 * index.ts — public surface of maker-beatrice-ssh.
 */

export {
  readHosts,
  readPrivateKey,
  readKnownHosts,
  writeKnownHost,
  sshBaseDir,
  type HostEntry,
} from './hoststore.js';
export { ToolRegistry } from './tools/registry.js';
export { registerListHostsTool } from './tools/list_hosts.js';
export { registerHostStatusTool } from './tools/host_status.js';
export { registerExecTool } from './tools/exec.js';
export { createBeatriceSshMcpServer, SSH_BUNDLE_VERSION } from './mcp.js';
export { createBeatriceSshMcpServerStdio } from './bin/beatrice-ssh.js';
