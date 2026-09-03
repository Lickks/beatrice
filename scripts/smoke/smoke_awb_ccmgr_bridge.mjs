#!/usr/bin/env node
/**
 * Smoke: AWB Server WebSocket bridge → cc-mgr daemon (original remote Claude path).
 *
 * Desktop-side RpcClient protocol handshake over the AWB `/cc-mgr` bridge
 * instead of SSH `nc -U`. Sends a raw NDJSON protocol/hello frame (no
 * maker-cc-manager source import needed — keeps this runnable with plain node
 * + ws) and verifies the response.
 *
 * Usage:
 *   node scripts/smoke/smoke_awb_ccmgr_bridge.mjs <server-url> <access-token>
 *
 * Requires AWB Server running with cc-mgr hosting enabled (Linux/Docker).
 */

import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
const require = createRequire(path.join(repoRoot, 'client', 'apps', 'desktop', 'package.json'));
const { WebSocket } = require('ws');

const [serverUrl, token] = process.argv.slice(2);
if (!serverUrl || !token) {
  console.error('usage: smoke_awb_ccmgr_bridge.mjs <server-url> <access-token>');
  process.exit(2);
}

const wsUrl = serverUrl.replace(/^http/, 'ws');
const ws = new WebSocket(`${wsUrl}/cc-mgr`, {
  headers: { Authorization: `Bearer ${token}` },
});

const timeout = setTimeout(() => {
  console.error('SMOKE_TIMEOUT: no hello response in 20s');
  ws.terminate();
  process.exit(1);
}, 20_000);

/** Raw NDJSON hello frame — protocol/hello { protocolVersion: 3 }. */
function helloFrame(id = 1) {
  return `${JSON.stringify({
    type: 'request',
    id,
    method: 'protocol/hello',
    params: { protocolVersion: 3, clientId: 'awb-smoke' },
  })}\n`;
}

ws.on('open', () => {
  ws.send(helloFrame());
});

let buffer = '';
ws.on('message', (data) => {
  buffer += Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    if (!line.trim()) continue;
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      continue;
    }
    if (frame.type === 'response' && frame.id === 1) {
      if (frame.error) {
        console.error('SMOKE_FAIL hello error:', JSON.stringify(frame.error));
        clearTimeout(timeout);
        process.exit(1);
      }
      console.log('HELLO_OK', JSON.stringify(frame.result));
      // Second frame: session/list to prove the bridge keeps routing.
      ws.send(
        `${JSON.stringify({
          type: 'request',
          id: 2,
          method: 'session/list',
          params: {},
        })}\n`,
      );
      return;
    }
    if (frame.type === 'response' && frame.id === 2) {
      if (frame.error) {
        console.error('SMOKE_FAIL session/list error:', JSON.stringify(frame.error));
        clearTimeout(timeout);
        process.exit(1);
      }
      console.log('SESSION_LIST_OK', JSON.stringify(frame.result));
      console.log('SMOKE_OK');
      clearTimeout(timeout);
      ws.close();
      process.exit(0);
    }
  }
});

ws.on('error', (err) => {
  console.error('WS_ERROR:', err?.message ?? String(err));
  clearTimeout(timeout);
  process.exit(1);
});

ws.on('close', () => {
  clearTimeout(timeout);
  process.exit(0);
});
