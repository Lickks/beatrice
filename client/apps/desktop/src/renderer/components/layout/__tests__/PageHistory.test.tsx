// @vitest-environment jsdom

import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { createHashRouter, RouterProvider, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';

import { PageHistoryProvider, usePageHistory } from '../PageHistory';

function HistoryControls() {
  const location = useLocation();
  const { back, forward } = usePageHistory();
  return (
    <>
      <output>{location.pathname}{location.search}</output>
      <button disabled={!back} onClick={back?.go}>Back</button>
      <button disabled={!forward} onClick={forward?.go}>Forward</button>
    </>
  );
}

let router: ReturnType<typeof createHashRouter> | undefined;
afterEach(() => {
  cleanup();
  router?.dispose();
});

function mount(path: string) {
  window.history.replaceState(null, '', `#${path}`);
  function TestPage() {
    return <PageHistoryProvider subscribe={instance.subscribe}><HistoryControls /></PageHistoryProvider>;
  }
  const instance = createHashRouter([{ path: '*', element: <TestPage /> }]);
  router = instance;
  render(<RouterProvider router={instance} />);
  return instance;
}

const back = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Back' });
const forward = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Forward' });

describe('desktop page history', () => {
  it('goes back from Team through the original Solo route and can go forward again', async () => {
    const source = '/cc-agent/session-a?pane=chat';
    const issue = '/team/space-a/issues/issue-a';
    const projects = '/team/space-a/projects';
    const app = mount(source);
    expect(back().disabled).toBe(true);
    expect(forward().disabled).toBe(true);
    await act(async () => app.navigate(issue));
    await act(async () => app.navigate(projects));
    back().click();
    await waitFor(() => expect(screen.getByText(issue)).toBeTruthy());
    back().click();
    await waitFor(() => expect(screen.getByText(source)).toBeTruthy());
    expect(back().disabled).toBe(true);
    forward().click();
    await waitFor(() => expect(screen.getByText(issue)).toBeTruthy());
    await act(async () => app.navigate('/team/space-a/chat'));
    expect(forward().disabled).toBe(true);
  });

  it('returns to the notification URL after its entry was replaced before opening a task', async () => {
    const inbox = '/team/space-a/inbox?view=archived';
    const notification = `${inbox}&issue=issue-a`;
    const issue = '/team/space-a/issues/issue-a';
    const app = mount(inbox);
    await act(async () => {
      void app.navigate(notification, { replace: true });
      await app.navigate(issue);
    });
    back().click();
    await waitFor(() => expect(screen.getByText(notification)).toBeTruthy());
    forward().click();
    await waitFor(() => expect(screen.getByText(issue)).toBeTruthy());
  });
});
