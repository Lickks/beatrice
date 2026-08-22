/**
 * AWB 样本来源：skill 用量统计读 Server operator 的 Claude 会话记录。
 *
 * AWB 会话跑在容器里，transcript 写在 operator HOME 的 claude-home 下，桌面本机
 * `~/.claude` 里什么都没有——所以产品模式下必须从 Server 取样，否则统计恒为 0，
 * 诊断会话拿到的证据索引也指向本机不存在的路径。
 *
 * 解析仍然复用 `usageAnalyzer`：换的只是「文件从哪来」，口径与本机模式一致。
 */

import path from 'node:path';
import { createHash } from 'node:crypto';

import { awbListTranscripts, awbReadTranscriptChunk } from '../awb/fsBridge.js';
import { createLogger } from '../logger.js';
import type { SourceStat, TranscriptProvider, TranscriptSource } from './usageIndexer';
import { recentWindowStartMs } from './usageWindow';

const log = createLogger('skillhub/awbUsage');

/** 单轮刷新最多拉多少字节，避免首次索引把整个会话历史一次性拽下来卡住。 */
const MAX_BYTES_PER_REFRESH = 64 * 1024 * 1024;
/** 单个文件的读取上限；超大 transcript 只取前面部分，够覆盖 skill 注入。 */
const MAX_BYTES_PER_FILE = 32 * 1024 * 1024;

interface RemoteStatCache {
  fetchedAt: number;
  byPath: Map<string, SourceStat>;
}

let statCache: RemoteStatCache | null = null;
const STAT_CACHE_TTL_MS = 30_000;

/**
 * Server 路径是 POSIX 的，桌面可能跑在 Windows —— 必须用 posix 版本解析，
 * 否则 `path.basename` 在 Windows 上会把 `/a/b.jsonl` 当成整体。
 */
function remoteBasename(filePath: string, ext?: string): string {
  return path.posix.basename(filePath, ext);
}

function remoteDirname(filePath: string): string {
  return path.posix.dirname(filePath);
}

/** 与本机索引同一条规则：子代理 transcript 用路径 hash 后缀区分同名会话。 */
function sdkSessionIdFromRemoteFile(filePath: string): string {
  const basename = remoteBasename(filePath, '.jsonl');
  if (remoteBasename(remoteDirname(filePath)) !== 'subagents') return basename;
  const suffix = createHash('sha256').update(filePath).digest('hex').slice(0, 12);
  return `${basename}-${suffix}`;
}

async function fetchRemoteStats(sinceMs: number): Promise<Map<string, SourceStat>> {
  const listed = await awbListTranscripts({ sinceMs });
  if (listed.truncated) {
    log.warn('[awbUsage] transcript list truncated by server cap; usage stats may miss old sessions');
  }
  const byPath = new Map<string, SourceStat>();
  for (const file of listed.files) {
    byPath.set(file.path, { mtimeMs: file.mtimeMs, sizeBytes: file.sizeBytes });
  }
  statCache = { fetchedAt: Date.now(), byPath };
  return byPath;
}

/** 拼回整个文件：分析器是跨行有状态的，必须拿到完整 transcript。 */
async function readRemoteTranscript(filePath: string): Promise<string> {
  const parts: string[] = [];
  let offset = 0;
  let total = 0;
  for (;;) {
    const chunk = await awbReadTranscriptChunk(filePath, offset);
    if (!chunk) break;
    if (chunk.reset) {
      // 文件被重写/轮转：丢掉已读部分从头来，不能把两段拼成一份假 transcript。
      parts.length = 0;
      total = 0;
    }
    parts.push(chunk.content);
    total += chunk.content.length;
    offset = chunk.nextOffset;
    if (chunk.eof) break;
    if (chunk.nextOffset <= chunk.offset) break; // 无进展，防御死循环
    if (total >= MAX_BYTES_PER_FILE) {
      log.warn(`[awbUsage] transcript exceeds per-file cap, truncating: ${filePath}`);
      break;
    }
  }
  return parts.join('');
}

export const awbTranscriptProvider: TranscriptProvider = {
  origin: 'awb',

  async discover(options) {
    const recentSince = recentWindowStartMs(options.nowMs ?? Date.now());
    let byPath: Map<string, SourceStat>;
    try {
      byPath = await fetchRemoteStats(recentSince);
    } catch (err) {
      // 未登录 / Server 不可达：本轮拿不到样本，但已入库的统计照常展示，
      // 也不能因此把旧记录当过期清掉。
      log.warn('[awbUsage] transcript list failed:', err instanceof Error ? err.message : String(err));
      return { sources: [], hadDiscoveryFailure: true };
    }
    const sources: TranscriptSource[] = [];
    let budget = MAX_BYTES_PER_REFRESH;
    const entries = [...byPath.entries()].sort((a, b) => b[1].mtimeMs - a[1].mtimeMs);
    let hadDiscoveryFailure = false;
    for (const [filePath, stat] of entries) {
      if (budget <= 0) {
        // 预算用尽 = 本轮样本不完整，必须如实上报：调用方据此不做过期清理，
        // 免得把还没扫到的历史证据当成"已消失"删掉。
        hadDiscoveryFailure = true;
        break;
      }
      budget -= stat.sizeBytes;
      const sdkSessionId = sdkSessionIdFromRemoteFile(filePath);
      sources.push({
        agentKind: 'claude-code',
        rawFilePath: filePath,
        sessionId: `claude-${sdkSessionId}`,
        sdkSessionId,
        mtimeMs: stat.mtimeMs,
        sizeBytes: stat.sizeBytes,
      });
    }
    return { sources, hadDiscoveryFailure };
  },

  async statSource(file) {
    const cached = statCache;
    if (cached && Date.now() - cached.fetchedAt < STAT_CACHE_TTL_MS) {
      return cached.byPath.get(file) ?? null;
    }
    try {
      const byPath = await fetchRemoteStats(0);
      return byPath.get(file) ?? null;
    } catch {
      return null;
    }
  },

  readTranscriptFile: readRemoteTranscript,
};

/** 测试用：清掉列表缓存，避免用例之间互相影响。 */
export function resetAwbTranscriptStatCache(): void {
  statCache = null;
}
