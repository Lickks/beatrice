/**
 * Beatrice Server 账号的个人资料（显示名、头像）。Solo、Team 共用应用设置里的「个人资料」。
 *
 * Server 上存一份（`/team/v1/me/profile`，团队空间里别人看到的就是它），本机 `awb-profile.json` 留一份给侧栏、设置卡片：
 *
 * - 保存：先存本机再写 Server；Server 连不上就记成待同步，下次启动 / 登录时补写
 * - 启动 / 登录：有待同步的先补写，没有就照 Server 的来（换台电脑也拿得到头像，管理端改的名字也跟过来）
 *
 * 本机没有这份文件（老用户升级、刚登录）时显示名照旧取登录凭证里的 displayName。
 */
import fs from 'node:fs';
import path from 'node:path';

import { app, nativeImage } from 'electron';

import { createLogger } from '../logger.js';
import { TeamHttpError, teamRequest } from '../team/teamHttp.js';
import { atomicWriteFileSync } from '../utils/atomicWriteFile.js';
import { readAwbSessionCredentials } from './store.js';

const log = createLogger('awb/profile');

const FILE_NAME = 'awb-profile.json';
const PROFILE_PATH = '/team/v1/me/profile';
/** 头像缩成这个边长的正方形再存，团队空间成员名册里每人一份，不能大 */
export const AVATAR_SIZE = 128;

export interface AwbLocalProfile {
  /** 这份资料是哪个账号的（awb-session.json 的 user） */
  user: string;
  displayName: string;
  /** 头像 data URL；空串 = 没设 */
  avatar: string;
  /** 本机改了、还没写到 Server */
  pending: boolean;
}

interface ServerProfile {
  display_name: string;
  avatar: string;
}

function filePath(): string {
  return path.join(app.getPath('userData'), FILE_NAME);
}

/** 本机资料；不是这个账号的、文件坏了都当没有。 */
export function readAwbLocalProfile(user: string): AwbLocalProfile | null {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath(), 'utf8')) as Partial<AwbLocalProfile>;
    if (raw.user !== user || typeof raw.displayName !== 'string' || typeof raw.avatar !== 'string')
      return null;
    return {
      user,
      displayName: raw.displayName,
      avatar: raw.avatar,
      pending: raw.pending === true,
    };
  } catch {
    return null;
  }
}

function writeLocal(profile: AwbLocalProfile): void {
  atomicWriteFileSync(filePath(), `${JSON.stringify(profile)}\n`);
}

function fromServer(user: string, server: ServerProfile): AwbLocalProfile {
  return { user, displayName: server.display_name, avatar: server.avatar || '', pending: false };
}

const same = (a: AwbLocalProfile | null, b: AwbLocalProfile) =>
  a !== null && a.displayName === b.displayName && a.avatar === b.avatar && a.pending === b.pending;

/** Server 拒收（参数不对）才算保存失败；连不上、超时、5xx、旧版 Server 没有这个接口都算「先存本机」。 */
function rejectedByServer(error: unknown): boolean {
  return (
    error instanceof TeamHttpError &&
    error.status >= 400 &&
    error.status < 500 &&
    ![401, 404, 408, 429].includes(error.status)
  );
}

/**
 * 保存资料。不传的字段不改；avatar 传 null 清掉。
 * 返回 `synced: false` 表示只存在本机（调用方提示用户）。
 */
export async function saveAwbProfile(changes: {
  displayName?: string;
  avatar?: string | null;
}): Promise<{ synced: boolean }> {
  const creds = readAwbSessionCredentials();
  if (!creds) throw new TeamHttpError('not signed in', 'not_configured', 401);
  const before = readAwbLocalProfile(creds.user) ?? {
    user: creds.user,
    displayName: creds.displayName,
    avatar: '',
    pending: false,
  };
  const next: AwbLocalProfile = {
    ...before,
    ...(changes.displayName !== undefined ? { displayName: changes.displayName } : {}),
    ...(changes.avatar !== undefined ? { avatar: changes.avatar ?? '' } : {}),
    pending: true,
  };
  writeLocal(next);
  try {
    const server = await teamRequest<ServerProfile>('PATCH', PROFILE_PATH, {
      display_name: next.displayName,
      avatar: next.avatar,
    });
    writeLocal(fromServer(creds.user, server));
    return { synced: true };
  } catch (error) {
    if (rejectedByServer(error)) {
      writeLocal(before);
      throw error;
    }
    log.warn('profile saved locally; server sync deferred', {
      error: error instanceof Error ? error.message : String(error),
    });
    return { synced: false };
  }
}

/** 启动 / 登录后对一次账：返回本机资料有没有变（变了调用方重新广播登录态）。失败只记日志。 */
export async function syncAwbProfile(): Promise<boolean> {
  const creds = readAwbSessionCredentials();
  if (!creds) return false;
  const local = readAwbLocalProfile(creds.user);
  try {
    const server = local?.pending
      ? await teamRequest<ServerProfile>('PATCH', PROFILE_PATH, {
          display_name: local.displayName,
          avatar: local.avatar,
        })
      : await teamRequest<ServerProfile>('GET', PROFILE_PATH);
    // 请求期间换了账号：不写
    if (readAwbSessionCredentials()?.user !== creds.user) return false;
    const next = fromServer(creds.user, server);
    if (same(readAwbLocalProfile(creds.user), next)) return false;
    writeLocal(next);
    return true;
  } catch (error) {
    log.warn('profile sync skipped', {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/** 选好的图裁成居中的正方形、缩到 {@link AVATAR_SIZE}，JPEG 存 JPEG，其余存 PNG（保住透明底）。 */
export function avatarDataUrl(buffer: Uint8Array, mimeType: string): string {
  const image = nativeImage.createFromBuffer(Buffer.from(buffer));
  if (image.isEmpty())
    throw new TeamHttpError('avatar file is not an image', 'invalid_params', 400);
  const { width, height } = image.getSize();
  const side = Math.min(width, height);
  const square = image.crop({
    x: Math.floor((width - side) / 2),
    y: Math.floor((height - side) / 2),
    width: side,
    height: side,
  });
  const small =
    side > AVATAR_SIZE
      ? square.resize({ width: AVATAR_SIZE, height: AVATAR_SIZE, quality: 'best' })
      : square;
  return mimeType === 'image/jpeg'
    ? `data:image/jpeg;base64,${small.toJPEG(90).toString('base64')}`
    : `data:image/png;base64,${small.toPNG().toString('base64')}`;
}
