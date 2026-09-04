/**
 * Smoke (integration, skip-if-unavailable): AWB Server WebSocket bridge →
 * cc-mgr daemon (original remote Claude path).
 *
 * Boots a real AWB Server (temp data dir, demo-free engine not needed here —
 * cc-mgr hosting is independent of AWB_ENGINE), seeds an operator + token,
 * points it at the real cc-mgr bundle, connects a desktop-side RpcClient over
 * the `/cc-mgr` WebSocket bridge and runs protocol/hello + session/list.
 *
 * Skipped when:
 *   - platform can't do unix sockets (bridge disabled), or
 *   - cc-mgr bundle path is unavailable via AWB_CC_MGR_BUNDLE (default: repo
 *     build output `client/packages/maker-cc-manager/dist/cc-mgr.mjs`).
 */

import { Duplex } from 'node:stream';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';

import { RpcClient, METHODS } from '../src/index.js';

// __tests__ → maker-cc-manager → packages → client → 仓库根，四级。
// 少算两级会让下面所有路径（含 bundle 探测）全部落空，测试则静默 skip 而不是报错。
const repoRoot = path.resolve(
  fileURLToPath(new URL('.', import.meta.url)),
  '..',
  '..',
  '..',
  '..',
);
const serverRoot = path.join(repoRoot, 'server');
// 三个角色包各在一层：shared 两边都要，节点再加 execution-node。
const serverPythonPath = [
  path.join(serverRoot, 'shared'),
  path.join(serverRoot, 'execution-node'),
].join(path.delimiter);
const awbctl = path.join(serverRoot, 'execution-node', 'cli', 'awbctl.py');
const bundleCandidates = [
  process.env.AWB_CC_MGR_BUNDLE,
  path.join(repoRoot, 'client', 'packages', 'maker-cc-manager', 'dist', 'cc-mgr.mjs'),
].filter(Boolean) as string[];

const bundle = bundleCandidates.find((p) => fs.existsSync(p));
const hasUnixSockets = process.platform !== 'win32';

// 这套用例现在跑不起来，而且**不是**因为环境缺东西：它靠
// `awbctl operator create` + `awbctl token issue` 准备账号和令牌，
// 而 awbctl 早就不提供这两条了——建号与签发 Node token 都归控制面。
// 重新启用要把这两步换成走控制面 Admin API + 登录分配流程。
//
// 在此之前显式停用，而不是让它继续「看起来是环境不满足所以跳过」：
// 此前 repoRoot 少算两级，bundle 探测永远落空，这套用例静默跳过了很久，
// 里面的路径烂掉也没人发现。
const FIXTURE_NEEDS_CONTROL_PLANE = true;
const available = Boolean(bundle) && hasUnixSockets && !FIXTURE_NEEDS_CONTROL_PLANE;

describe('AWB Server cc-mgr WebSocket bridge', () => {
  let server: ReturnType<typeof spawn> | null = null;
  let base = '';
  let token = '';
  let dataDir = '';

  async function run(cmd: string, args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (err += d));
      p.on('close', (code) => {
        if (code === 0) resolve(out);
        else reject(new Error(`${cmd} ${args.join(' ')} => ${code}\n${err || out}`));
      });
    });
  }

  async function rpc(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const r = await fetch(`${base}/rpc`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ method, params }),
    });
    const body = await r.json();
    if (!r.ok || body.error) throw new Error(JSON.stringify(body));
    return body.result;
  }

  function wsToDuplex(ws: WebSocket): Duplex {
    const duplex = new Duplex({
      read() {
        /* push-driven */
      },
      write(chunk: Buffer, _enc, cb) {
        if (ws.readyState === WebSocket.OPEN) ws.send(chunk, cb);
        else cb(new Error('websocket not open'));
      },
      final(cb) {
        if (ws.readyState === WebSocket.OPEN) ws.close();
        cb();
      },
      destroy(err, cb) {
        try {
          ws.terminate();
        } catch {
          /* ignore */
        }
        cb(err);
      },
    });
    ws.on('message', (data) => {
      duplex.push(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
    });
    ws.on('close', () => duplex.destroy());
    ws.on('error', (err) => duplex.destroy(err));
    return duplex;
  }

  beforeAll(async () => {
    if (!available) return;
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awb-ccmgr-'));
    await run('python', [awbctl, '--data-dir', dataDir, 'operator', 'create', 'alice']);
    const issueOut = await run('python', [
      awbctl,
      '--data-dir',
      dataDir,
      'token',
      'issue',
      '--operator',
      'alice',
    ]);
    token = JSON.parse(issueOut).access_token;
    const port = 19110 + Math.floor(Math.random() * 200);
    base = `http://127.0.0.1:${port}`;
    server = spawn(
      'python',
      ['-m', 'awb_node', '--data-dir', dataDir, '--port', String(port), '--host', '127.0.0.1'],
      {
        cwd: serverRoot,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          PYTHONPATH: serverPythonPath,
          // 入口自报 execution-node，与 AWB_ROLE 不符会被 cli.run 拒绝启动；
          // settings.role 默认是 control-plane，所以这里必须显式给。
          AWB_ROLE: 'execution-node',
          AWB_ENGINE: 'demo',
          AWB_CC_MGR_BUNDLE: bundle!,
          AWB_CC_MGR_ENABLED: 'true',
        },
      },
    );
    let stderr = '';
    server.stderr?.on('data', (d) => (stderr += d));
    for (let i = 0; i < 60; i++) {
      try {
        const r = await fetch(`${base}/health`);
        if (r.ok) break;
      } catch {
        /* retry */
      }
      await new Promise((res) => setTimeout(res, 250));
    }
    const health = await fetch(`${base}/health`).then((r) => r.json());
    if (!health?.ccmgr?.enabled) {
      throw new Error(`cc-mgr not enabled on server: ${JSON.stringify(health?.ccmgr)}\n${stderr}`);
    }
  }, 30_000);

  afterAll(async () => {
    server?.kill('SIGTERM');
    await new Promise((res) => setTimeout(res, 500));
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  it.runIf(available)('protocol/hello + session/list over the WebSocket bridge', async () => {
    const wsUrl = base.replace(/^http/, 'ws');
    const ws = new WebSocket(`${wsUrl}/cc-mgr`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    await new Promise<void>((resolve, reject) => {
      ws.on('open', () => resolve());
      ws.on('error', reject);
    });
    const duplex = wsToDuplex(ws);
    const client = new RpcClient(duplex, {});
    try {
      const hello = await client.hello({ timeoutMs: 10_000 });
      expect(hello.protocolVersion).toBe(3);
      const list = await client.request(METHODS.SESSION_LIST, {}, { timeoutMs: 10_000 });
      expect(list).toHaveProperty('sessions');
      client.dispose();
    } finally {
      ws.close();
    }
  });

  it.runIf(available)('ccmgr_ensure RPC spawns the daemon', async () => {
    const result = (await rpc('ccmgr_ensure', {})) as { operator: string; socket: string };
    expect(result.operator).toBe('alice');
    expect(result.socket).toContain('alice.sock');
    expect(fs.existsSync(result.socket)).toBe(true);
  });
});
