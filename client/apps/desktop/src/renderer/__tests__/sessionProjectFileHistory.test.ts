import { describe, expect, it } from 'vitest';

import { historicalProjectFileBoundary } from '../../shared/sessionProjectFileHistory';

describe('historicalProjectFileBoundary', () => {
  it('retains the attachment origin across multiple project moves', () => {
    const first = { through: 1200, workingDir: 'awb://source', remoteHostId: 'awb' };
    const second = { through: 2200, workingDir: 'ssh://host/', remoteHostId: 'host' };
    const history = [first, second];
    expect(historicalProjectFileBoundary(history, new Date(1200).toISOString())).toBe(first);
    expect(historicalProjectFileBoundary(history, new Date(1201).toISOString())).toBe(second);
    expect(historicalProjectFileBoundary(history, new Date(2201).toISOString())).toBeUndefined();
  });
});
