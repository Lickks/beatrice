/**
 * host-transfer —— host_upload / host_download 的 Server 那一头。
 *
 * Server 一侧不限工作区:执行节点以 operator 身份在它的沙箱里读写,operator 自己
 * 够得着的都行(见 server awb_node/workspace/operator_fs.py)。相对路径挂在会话
 * 工作区下。本机一侧(覆盖保护、原子落盘)在 host-exec.ts,本模块只管和 Server
 * 说话 —— 单独成文件是为了不让 host-exec 直接依赖 AWB 登录态那条链。
 */

import {
  assertBoundAwbFsContextCurrent,
  awbRpcPath,
  awbUploadSourceFromBufferFile,
  awbWorkdirScope,
  captureBoundAwbFsContext,
  getAwbUploadMaxBytes,
} from '../awb/fsBridge.js';
import { AwbHttpError } from '../awb/httpClient.js';

export interface HostServerFiles {
  maxUploadBytes(): Promise<number>;
  /** 把本机文件 `localPath`(`size` 字节)写到 Server 的 `serverPath`。 */
  put(
    localPath: string,
    size: number,
    serverPath: string,
    overwrite: boolean,
  ): Promise<{ path: string; size: number }>;
  /** 逐块读 Server 上的 `serverPath`。 */
  get(serverPath: string, onChunk: (chunk: Uint8Array) => Promise<void>): Promise<void>;
}

/** Server 路径 → 请求参数。绝对路径原样;相对路径挂在会话工作区(含 worktree 子路径)下。 */
export function serverTarget(
  serverPath: string,
  workdir: string | null,
): { workspace: string | null; path: string } {
  const raw = serverPath.trim().replace(/\\/g, '/');
  if (raw.startsWith('/')) return { workspace: null, path: raw };
  if (!workdir) throw new Error(`Server 路径要写绝对路径: ${serverPath}`);
  const scope = awbWorkdirScope(workdir);
  return { workspace: scope.workspace, path: awbRpcPath(scope, raw) };
}

/** 新接口自己会回的 404:文件不存在、工作区不存在。 */
const KNOWN_NOT_FOUND_CODES = new Set(['fs_not_found', 'not_found']);

function explain(err: unknown): Error {
  // 没这两个接口的旧执行节点回的是框架的 404,错误码是客户端兜底填的。
  if (err instanceof AwbHttpError && err.status === 404 && !KNOWN_NOT_FOUND_CODES.has(err.code)) {
    return new Error('Server 执行节点版本过低，不支持 host_upload / host_download，需要升级执行节点');
  }
  return err instanceof Error ? err : new Error(String(err));
}

/**
 * `workdir` 是会话在 Server 上的工作目录(awbAttachmentWorkdir 的口径);返回
 * null 表示会话不在 Beatrice Server 上,两个工具直接报错。
 */
export function createAwbServerFiles(workdir: () => string | null): HostServerFiles {
  const requireWorkdir = (): string | null => {
    const current = workdir();
    if (current === null) {
      throw new Error('当前会话不在 Beatrice Server 上，没有可传输的 Server 文件');
    }
    return current;
  };
  return {
    maxUploadBytes: getAwbUploadMaxBytes,
    async put(localPath, size, serverPath, overwrite) {
      const { workspace, path } = serverTarget(serverPath, requireWorkdir());
      const context = captureBoundAwbFsContext();
      try {
        const res = await context.client.fsOperatorPut(
          workspace,
          path,
          awbUploadSourceFromBufferFile(localPath, size),
          overwrite,
        );
        return { path: res.path, size: Number(res.size) || size };
      } catch (err) {
        throw explain(err);
      }
    },
    async get(serverPath, onChunk) {
      const { workspace, path } = serverTarget(serverPath, requireWorkdir());
      const context = captureBoundAwbFsContext();
      let response: Response;
      try {
        response = await context.client.fsOperatorGet(workspace, path);
      } catch (err) {
        throw explain(err);
      }
      const reader = response.body!.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          assertBoundAwbFsContextCurrent(context);
          if (value?.byteLength) await onChunk(value);
        }
      } finally {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
    },
  };
}
