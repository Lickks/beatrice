import { describe, expect, it } from 'vitest';

import { awbLogicalWorkspaceKey, decodeAwbSdkSessionId } from '../chatTransport.js';

describe('AWB durable desktop→server session binding', () => {
  it('decodes awb:<id> sdkSessionId marker', () => {
    expect(decodeAwbSdkSessionId('awb:sess_abc')).toBe('sess_abc');
    expect(decodeAwbSdkSessionId('  awb:sess_xyz  ')).toBe('sess_xyz');
  });

  it('rejects non-AWB or empty markers', () => {
    expect(decodeAwbSdkSessionId(null)).toBeNull();
    expect(decodeAwbSdkSessionId(undefined)).toBeNull();
    expect(decodeAwbSdkSessionId('')).toBeNull();
    expect(decodeAwbSdkSessionId('sess_abc')).toBeNull();
    expect(decodeAwbSdkSessionId('resume_deadbeef')).toBeNull();
    expect(decodeAwbSdkSessionId('awb:')).toBeNull();
  });

  it('keys logical workspaces by normalized server, operator, and workspace', () => {
    const base = awbLogicalWorkspaceKey(
      { serverUrl: 'HTTPS://AWB.EXAMPLE/', operator: 'Alice' },
      'awb://project',
    );
    expect(base).toBe(awbLogicalWorkspaceKey(
      { serverUrl: 'https://awb.example', operator: 'alice' },
      'project',
    ));
    expect(base).not.toBe(awbLogicalWorkspaceKey(
      { serverUrl: 'https://awb.example', operator: 'bob' },
      'project',
    ));
    expect(base).not.toBe(awbLogicalWorkspaceKey(
      { serverUrl: 'https://other.example', operator: 'alice' },
      'project',
    ));
    expect(base).not.toBe(awbLogicalWorkspaceKey(
      { serverUrl: 'https://awb.example', operator: 'alice' },
      'other',
    ));
  });
});
