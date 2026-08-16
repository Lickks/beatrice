import { describe, expect, it } from 'vitest';
import {
  maskToken,
  parseAwbWorkdirParts,
  parseClientProfileJson,
  parseClientProfileText,
  toPublicSnapshot,
} from '../awbProfile';

describe('awbProfile', () => {
  it('parses snake_case client-profile', () => {
    const p = parseClientProfileJson({
      server_url: 'http://127.0.0.1:8788/',
      access_token: 'awb_secret_token_value',
      operator: 'alice',
      display_name: 'Alice',
    });
    expect(p.serverUrl).toBe('http://127.0.0.1:8788');
    expect(p.accessToken).toBe('awb_secret_token_value');
    expect(p.operator).toBe('alice');
    expect(p.displayName).toBe('Alice');
  });

  it('parses camelCase', () => {
    const p = parseClientProfileText(
      JSON.stringify({
        serverUrl: 'https://awb.example',
        accessToken: 'tok',
        operator: 'bob',
      }),
    );
    expect(p.displayName).toBe('bob');
    expect(p.serverUrl).toBe('https://awb.example');
  });

  it('parses awbctl token issue --profile envelope via client_profile', () => {
    const p = parseClientProfileJson({
      token_id: 'tok_abc',
      access_token: 'awb_outer_should_not_matter_if_nested',
      operator: 'alice',
      label: '',
      note: 'store access_token securely; it will not be shown again',
      client_profile: {
        server_url: 'http://127.0.0.1:8788/',
        access_token: 'awb_nested_token_value',
        operator: 'alice',
        display_name: 'Alice',
      },
    });
    expect(p.serverUrl).toBe('http://127.0.0.1:8788');
    expect(p.accessToken).toBe('awb_nested_token_value');
    expect(p.operator).toBe('alice');
    expect(p.displayName).toBe('Alice');
  });

  it('rejects non-http url', () => {
    expect(() =>
      parseClientProfileJson({
        server_url: 'ssh://host',
        access_token: 't',
        operator: 'a',
      }),
    ).toThrow(/http/);
  });

  it('exposes full token and masked helper in public snapshot', () => {
    const full = 'awb_MkCwEq1Bbj1jYV3BiQPjrdNigWQ8Tk68';
    const snap = toPublicSnapshot({
      profile: {
        serverUrl: 'http://x',
        accessToken: full,
        operator: 'alice',
        displayName: 'Alice',
      },
      lastOkAt: 1,
      lastError: null,
    });
    expect(snap.configured).toBe(true);
    expect(snap.accessToken).toBe(full);
    expect(snap.tokenMasked).toContain('…');
    expect(snap.tokenMasked).not.toContain('MkCwEq1Bbj1jYV3BiQPjrdNigWQ8Tk68');
    expect(maskToken('short')).toBe('••••');
  });

  it('parseAwbWorkdirParts splits workspace + worktree rel', () => {
    expect(parseAwbWorkdirParts('awb://ws/.cindy-worktrees/pensive-lederberg')).toEqual({
      workspace: 'ws',
      rel: '.cindy-worktrees/pensive-lederberg',
    });
    expect(parseAwbWorkdirParts('awb://ws')).toEqual({ workspace: 'ws', rel: '' });
    expect(parseAwbWorkdirParts('awb://default')).toEqual({ workspace: 'default', rel: '' });
    expect(parseAwbWorkdirParts('plain-name')).toEqual({ workspace: 'plain-name', rel: '' });
    expect(parseAwbWorkdirParts('')).toEqual({ workspace: 'default', rel: '' });
    expect(parseAwbWorkdirParts('awb://ws/')).toEqual({ workspace: 'ws', rel: '' });
  });
});
