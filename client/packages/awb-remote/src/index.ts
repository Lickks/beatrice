/**
 * @cindy/awb-remote — Agent Workbench application-protocol client.
 *
 * Product remote path is Token + HTTP/SSE to Workbench Server, not SSH.
 * Wire this from desktop main; do not route Operator traffic through maker-remote-ssh.
 */

export { AwbClient, AwbError } from './client.js';
export type {
  AwbClientOptions,
  ClientProfile,
  FsEntry,
  Session,
  StreamEvent,
  Turn,
  TurnStartResult,
  Whoami,
  Workspace,
  WorkspaceExecResult,
} from './types.js';
