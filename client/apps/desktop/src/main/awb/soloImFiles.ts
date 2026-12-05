import path from 'node:path';
import { collectXdtFileRefs, transformXdtRefs } from '@cindy/im/xdt-refs';
import { awbAttachmentWorkdir, deriveRemoteHostIdForWorkingDir } from '../../shared/awbProfile.js';
import { guessMime, xdtFileUrlToAbsPath } from '../hook-control/outbound.js';
import { awbDownloadFileWithContext, awbWorkdirScope, captureBoundAwbFsContext } from './fsBridge.js';

const MAX_FILES = 4;
const FILE_LIMIT = 5 << 20;

export async function deliverSoloImFiles(
  workdir: string,
  text: string,
  wholeTurn: string,
  upload: (file: { index: number; name: string; mime: string; data: string }) => Promise<void>,
  signal: AbortSignal,
): Promise<string> {
  const files = new Set(collectXdtFileRefs(wholeTurn).map(file => file.url));
  if (files.size === 0) return text;
  const uploaded = new Set<string>();
  const scopedWorkdir = awbAttachmentWorkdir(workdir, deriveRemoteHostIdForWorkingDir(workdir, undefined));
  if (!scopedWorkdir) return text;
  const context = captureBoundAwbFsContext();
  const scope = awbWorkdirScope(scopedWorkdir);
  try {
    const { path: workspaceRoot } = await context.client.rpc<{ path?: string }>('workspace_get', { name: scope.workspace });
    if (!workspaceRoot?.startsWith('/')) throw new Error('Missing AWB workspace path');
    const root = path.posix.join(workspaceRoot, scope.rel);
    for (const url of files) {
      if (uploaded.size >= MAX_FILES || signal.aborted) break;
      try {
        const abs = xdtFileUrlToAbsPath(url);
        const rel = path.posix.relative(root, abs);
        if (!rel || rel === '..' || rel.startsWith('../') || path.posix.isAbsolute(rel) || abs.includes('\\')) continue;
        const chunks: Buffer[] = [];
        let size = 0;
        await awbDownloadFileWithContext(context, scopedWorkdir, rel, async chunk => {
          size += chunk.byteLength;
          if (size > FILE_LIMIT) throw new Error('IM reply file exceeds 5 MiB');
          chunks.push(Buffer.from(chunk));
        }, signal);
        signal.throwIfAborted();
        await upload({ index: uploaded.size, name: path.posix.basename(rel), mime: guessMime(rel),
          data: Buffer.concat(chunks, size).toString('base64') });
        uploaded.add(url);
      } catch {
        signal.throwIfAborted();
      }
    }
  } catch {
    signal.throwIfAborted();
  }
  const publicText = transformXdtRefs(text, { file: ({ url, alt }) => uploaded.has(url) ? '' : alt });
  return uploaded.size === files.size ? publicText : `${publicText}\n\n部分附件未能发送，请到 Beatrice 查看对话。`.trim();
}
