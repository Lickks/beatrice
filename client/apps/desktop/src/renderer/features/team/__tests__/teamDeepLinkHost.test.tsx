// @vitest-environment jsdom
/** Team 外壳接深链：Team 目的地就地处理，Solo 目的地交给 MainLayout；冷启动缓存的那条也接。 */
import { act, cleanup, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => vi.fn());
const join = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('react-router-dom', async (orig) => ({ ...(await orig<typeof import('react-router-dom')>()), useNavigate: () => nav }));
vi.mock('../spaces/shareLinkJoin', () => ({ useJoinByShareLink: () => join }));

import { TeamDeepLinkHost, takeSoloDeepLinkHandoff, type DeepLinkPayload } from '../TeamDeepLinkHost';

let push: (payload: DeepLinkPayload) => void = () => {};
let pending: DeepLinkPayload | null = null;
const unsubscribe = vi.fn();

beforeEach(() => {
  nav.mockReset();
  join.mockReset();
  pending = null;
  takeSoloDeepLinkHandoff();
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    onDeepLinkNavigate: (cb: (p: DeepLinkPayload) => void) => {
      push = cb;
      return unsubscribe;
    },
    takePendingDeepLink: async () => {
      const p = pending;
      pending = null;
      return p;
    },
  };
});
afterEach(cleanup);

const mount = () => render(<MemoryRouter><TeamDeepLinkHost /></MemoryRouter>);

describe('TeamDeepLinkHost', () => {
  it('opens Team destinations in place and joins share links', () => {
    mount();
    act(() => push({ type: 'team-issue', spaceId: 'tsp_1', issueId: 'tiss_2' }));
    expect(nav).toHaveBeenLastCalledWith('/team/tsp_1/issues/tiss_2');
    act(() => push({ type: 'team-chat', spaceId: 'tsp_1', chatId: 'tch_3', messageClientId: 'team:a b' }));
    expect(nav).toHaveBeenLastCalledWith('/team/tsp_1/chat?session=tch_3&message=team%3Aa%20b');
    act(() => push({ type: 'team-join', code: '0123456789abcdef01234567' }));
    expect(join).toHaveBeenCalledWith('0123456789abcdef01234567');
    expect(takeSoloDeepLinkHandoff()).toBeNull();
  });

  it('hands Solo destinations to MainLayout once, after switching to Solo', () => {
    mount();
    act(() => push({ type: 'session', id: 'sess_1' }));
    expect(nav).toHaveBeenCalledWith('/cc-agent');
    expect(takeSoloDeepLinkHandoff()).toEqual({ type: 'session', id: 'sess_1' });
    expect(takeSoloDeepLinkHandoff()).toBeNull();
  });

  it('takes the link buffered at cold start', async () => {
    pending = { type: 'team-issue', spaceId: 'tsp_1', issueId: 'tiss_9' };
    mount();
    await act(async () => {});
    expect(nav).toHaveBeenCalledWith('/team/tsp_1/issues/tiss_9');
  });
});
