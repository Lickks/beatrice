/**
 * Team 实时事件：main 进程对控制面开一条 SSE（`/team/v1/events`），转发给所有窗口。
 *
 * - 渲染进程收到 `team:event`：`{seq,type,space_id,user_id,payload,...}`，另有两种控制帧：
 *   `{type:'reset'}`（补不齐，整页重取）和 `{type:'connection', state:'open'|'closed'}`
 * - 断线按最后的 seq 重连补漏；401 先换票；退避 0.5s → 10s
 * - 首个窗口 `team:events:start` 时开流，登出 / 换账号时重连
 */
import http from 'node:http';
import https from 'node:https';

import { BrowserWindow } from 'electron';

import { refreshAwbSession } from '../awb/controlPlane.js';
import { onAwbSessionCredentialsChanged, readAwbSessionCredentials } from '../awb/store.js';
import { currentTeamEndpoint } from './teamHttp.js';

export const TEAM_EVENT_CHANNEL = 'team:event';

type Frame = Record<string, unknown>;

function broadcast(frame: Frame): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(TEAM_EVENT_CHANNEL, frame);
  }
}

/** 解析 SSE 文本流；纯函数，便于单测。返回剩余未完成的缓冲。 */
export function parseSseChunk(buffer: string, onFrame: (data: Frame, id: number | null) => void): string {
  let rest = buffer;
  for (;;) {
    const idx = rest.indexOf('\n\n');
    if (idx < 0) return rest;
    const block = rest.slice(0, idx);
    rest = rest.slice(idx + 2);
    let id: number | null = null;
    const data: string[] = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('id:')) id = Number(line.slice(3).trim());
      else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
    }
    if (!data.length) continue;
    try {
      onFrame(JSON.parse(data.join('\n')) as Frame, Number.isFinite(id) ? id : null);
    } catch {
      // 坏帧丢弃
    }
  }
}

class TeamEventStream {
  private started = false;
  private req: http.ClientRequest | null = null;
  private lastSeq: number | null = null;
  private backoffMs = 500;
  private timer: NodeJS.Timeout | null = null;
  private generation = 0;
  private owner: string | null = null;

  start(): void {
    if (this.started) return;
    this.started = true;
    onAwbSessionCredentialsChanged(() => this.onCredentialsChanged());
    this.connect();
  }

  private onCredentialsChanged(): void {
    const owner = readAwbSessionCredentials()?.user ?? null;
    if (owner !== this.owner) this.lastSeq = null; // 换了人：从头来，不能拿上个账号的游标
    this.reconnect(0);
  }

  private reconnect(delayMs: number): void {
    this.generation += 1;
    this.req?.destroy();
    this.req = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.connect(), delayMs);
    this.timer.unref?.();
  }

  private connect(): void {
    const creds = readAwbSessionCredentials();
    if (!creds) return; // 登录后 onCredentialsChanged 会再连
    this.owner = creds.user;
    let endpoint;
    try {
      endpoint = currentTeamEndpoint();
    } catch {
      return;
    }
    const gen = ++this.generation;
    const query = this.lastSeq === null ? '' : `?after=${this.lastSeq}`;
    const url = new URL(`${endpoint.baseUrl}/team/v1/events${query}`);
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${endpoint.token}`, Accept: 'text/event-stream' },
    });
    this.req = req;
    req.on('response', (res) => {
      if (gen !== this.generation) return res.destroy();
      if (res.statusCode === 401) {
        res.resume();
        void refreshAwbSession().then(
          () => this.reconnect(0),
          () => this.scheduleRetry(gen),
        );
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        this.scheduleRetry(gen);
        return;
      }
      this.backoffMs = 500;
      broadcast({ type: 'connection', state: 'open' });
      let buffer = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buffer = parseSseChunk(buffer + chunk, (frame, id) => {
          if (frame.type === 'ready') {
            if (this.lastSeq === null && typeof frame.seq === 'number') this.lastSeq = frame.seq;
            return;
          }
          if (id !== null) this.lastSeq = id;
          broadcast(frame);
        });
      });
      res.on('end', () => this.scheduleRetry(gen));
      res.on('error', () => this.scheduleRetry(gen));
    });
    req.on('error', () => this.scheduleRetry(gen));
    req.end();
  }

  private scheduleRetry(gen: number): void {
    if (gen !== this.generation) return;
    broadcast({ type: 'connection', state: 'closed' });
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, 10_000);
    this.reconnect(delay);
  }
}

export const teamEventStream = new TeamEventStream();
