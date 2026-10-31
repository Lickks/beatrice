import path from 'node:path';
import type { TeamConversationFileInput, TeamConversationFileResult } from '../../shared/teamConversation.js';
import { readAwbSessionCredentials, resolveAwbControlPlaneUrl } from '../awb/store.js';
import { requestRaw, teamRequest } from './teamHttp.js';

/** 访问票会在请求过程中轮换，归属检查只比较端点和稳定账号身份。 */
export function conversationFileScope(): string {
  const credentials = readAwbSessionCredentials();
  return credentials ? JSON.stringify([resolveAwbControlPlaneUrl(credentials), credentials.operator, credentials.user, credentials.nodeId]) : '';
}

/** 图片预览只驻内存，沿用 Team 预览字节上限；不新建媒体缓存或写本地库。 */
export const TEAM_CONVERSATION_FILE_MAX_BYTES = 30 * 1024 * 1024;
interface ChatFileTicket { node: { url: string }; token: string; root: string; path: string }

export function parseTeamConversationFileInput(raw: unknown): TeamConversationFileInput {
  const input = raw as Partial<TeamConversationFileInput> | null;
  if (!input || typeof input !== 'object' || Object.keys(input).some(key => !['chatId', 'path'].includes(key)) ||
      typeof input.chatId !== 'string' || !/^[\w-]{1,128}$/.test(input.chatId) ||
      typeof input.path !== 'string' || !input.path || input.path.length > 8192 || /[\x00-\x1f\\]/.test(input.path)) {
    throw new Error('Invalid Team conversation file input');
  }
  return input as TeamConversationFileInput;
}

/** 按真实字节判定图片，SVG/HTML 等主动内容不能经 data URL 进入页面。 */
function imageMime(bytes: Buffer): string | undefined {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (bytes.length >= 6 && ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))) return 'image/gif';
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (bytes.length >= 12 && bytes.toString('ascii', 4, 8) === 'ftyp' && ['avif', 'avis'].includes(bytes.toString('ascii', 8, 12))) return 'image/avif';
  return undefined;
}

/** 只有 CP 签发的聊天根目录票能访问节点固定下载端点，票和节点 URL 不出 main。 */
export async function readTeamConversationFile(input: TeamConversationFileInput, deps = { teamRequest, requestRaw, getScope: conversationFileScope }): Promise<TeamConversationFileResult> {
  const scope = deps.getScope();
  if (!scope) throw new Error('Team file requires a signed-in account');
  const ticket = await deps.teamRequest<ChatFileTicket>('POST', `/team/v1/chats/${encodeURIComponent(input.chatId)}/file-access`, { path: input.path });
  if (!ticket || typeof ticket.root !== 'string' || !ticket.root.startsWith('/') ||
      typeof ticket.path !== 'string' || !ticket.path.startsWith(ticket.root.replace(/\/+$/, '') + '/') ||
      /[\x00-\x1f\\]/.test(ticket.path) || path.posix.normalize(ticket.path) !== ticket.path ||
      typeof ticket.token !== 'string' || !ticket.token || typeof ticket.node?.url !== 'string') throw new Error('Invalid Team file access ticket');
  const expected = path.posix.resolve(ticket.root, input.path);
  if (expected !== ticket.path) throw new Error('Team file access path mismatch');
  const endpoint = new URL(ticket.node.url);
  if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error('Invalid Team file node');
  }
  const url = new URL(`${endpoint.toString().replace(/\/+$/, '')}/fs/download`);
  url.searchParams.set('path', ticket.path);
  if (scope !== deps.getScope()) throw new Error('Team file account changed');
  const response = await deps.requestRaw(url.toString(), { method: 'GET', headers: { Authorization: `Bearer ${ticket.token}` },
    maxResponseBytes: TEAM_CONVERSATION_FILE_MAX_BYTES });
  if (scope !== deps.getScope()) throw new Error('Team file account changed');
  if (response.status !== 200 || response.body.length > TEAM_CONVERSATION_FILE_MAX_BYTES) throw new Error('Team conversation file unavailable');
  const mimeType = imageMime(response.body);
  if (!mimeType) throw new Error('Unsupported Team conversation image');
  return { mimeType, byteLength: response.body.length, dataUrl: `data:${mimeType};base64,${response.body.toString('base64')}` };
}
