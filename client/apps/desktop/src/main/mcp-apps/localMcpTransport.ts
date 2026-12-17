// Copyright 2026 Lixiang Zhuo and the Beatrice contributors
// SPDX-License-Identifier: Apache-2.0
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

import { getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';

import { spawnLocalMcpProcess } from '../mcp-integrations/localMcpProcess.js';

/** Uses the SDK's stdio codec on child pipes that Main owns and can terminate together. */
export class LocalMcpTransport implements Transport {
  onclose?: Transport['onclose'];
  onerror?: Transport['onerror'];
  onmessage?: Transport['onmessage'];

  private process?: ReturnType<typeof spawnLocalMcpProcess>;
  private codec?: StdioServerTransport;
  private closing?: Promise<void>;

  constructor(
    private readonly command: string,
    private readonly args: string[],
    private readonly env?: Record<string, string>,
  ) {}

  async start(): Promise<void> {
    if (this.process || this.closing) throw new Error('Local MCP transport already started or closed');
    this.process = spawnLocalMcpProcess(this.command, this.args, { ...getDefaultEnvironment(), ...process.env, ...this.env });
    const { child } = this.process;
    const codec = new StdioServerTransport(child.stdout, child.stdin);
    this.codec = codec;
    codec.onmessage = (message) => this.onmessage?.(message);
    codec.onerror = (error) => this.onerror?.(error);
    codec.onclose = () => { void this.close().catch((error) => this.onerror?.(error)); };
    child.stdin.on('error', (error) => this.onerror?.(error));
    child.stderr.resume();
    child.once('close', codec.onclose);
    await Promise.all([once(child, 'spawn'), codec.start()]);
  }

  async send(message: JSONRPCMessage): Promise<void> {
    const input = this.process?.child.stdin;
    if (!input || this.closing) throw new Error('Local MCP transport is closed');
    await new Promise<void>((resolve, reject) => {
      input.write(serializeMessage(message), (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }

  close(): Promise<void> {
    this.closing ??= Promise.resolve().then(async () => {
      const owned = this.process;
      if (owned?.child.pid && process.platform !== 'win32' && owned.child.exitCode === null && owned.child.signalCode === null) {
        // Give the server a chance to finish after EOF. On Windows the .cmd
        // launcher must stay alive until taskkill can find its descendants.
        const exited = once(owned.child, 'exit').catch(() => {});
        owned.child.stdin.end();
        await Promise.race([exited, delay(1_000, undefined, { ref: false })]);
      }
      await owned?.terminate();
      if (this.codec) {
        this.codec.onclose = undefined;
        await this.codec.close();
      }
      this.process = undefined;
      this.codec = undefined;
      this.onclose?.();
    });
    return this.closing;
  }
}
