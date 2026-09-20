import { describe, expect, it } from 'vitest';

import { findSessionNotificationSession } from '@/lib/sessionEventNotification';

describe('findSessionNotificationSession', () => {
  it('looks up a notification session across multiple snapshots', () => {
    const localVisible = [{ id: 'visible', title: 'Visible' }];
    const allLocal = [{ id: 'archived', title: 'Renamed archived task' }];

    expect(findSessionNotificationSession('archived', [localVisible, allLocal])).toEqual(
      allLocal[0],
    );
    expect(findSessionNotificationSession('missing', [localVisible, allLocal])).toBeNull();
  });

  it('prefers a named snapshot when the visible snapshot still has the draft title', () => {
    const visible = [{ id: 'same-session', title: 'New Maker' }];
    const complete = [{ id: 'same-session', title: 'Renamed task' }];

    expect(findSessionNotificationSession('same-session', [visible, complete])).toEqual(
      complete[0],
    );
  });
});
