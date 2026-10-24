import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../awb/controlPlane.js', () => ({ refreshAwbSession: vi.fn(), getAwbControlPlaneUrl: () => 'http://cp' }));
vi.mock('../../awb/store.js', () => ({
  onAwbSessionCredentialsChanged: vi.fn(),
  readAwbSessionCredentials: () => null,
  resolveAwbControlPlaneUrl: () => 'http://cp',
}));

import { parseSseChunk } from '../teamEvents';

describe('parseSseChunk', () => {
  it('parses complete frames, keeps partial tail, skips comments', () => {
    const frames: Array<[unknown, number | null]> = [];
    const rest = parseSseChunk(
      'data: {"type":"ready","seq":3}\n\n: ping\n\nid: 4\ndata: {"type":"issue:created"}\n\nid: 5\ndata: {"ty',
      (f, id) => frames.push([f, id]),
    );
    expect(frames).toEqual([
      [{ type: 'ready', seq: 3 }, null],
      [{ type: 'issue:created' }, 4],
    ]);
    expect(rest).toBe('id: 5\ndata: {"ty');
  });
});
