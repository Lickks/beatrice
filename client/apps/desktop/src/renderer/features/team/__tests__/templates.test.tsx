// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() }));
const confirm = vi.hoisted(() => vi.fn(async () => true));
const space = vi.hoisted(() => ({ role: 'owner', myId: 'u1' }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, o?: Record<string, unknown>) => (o ? `${k}(${Object.values(o).join(',')})` : k),
    i18n: { language: 'en' },
  }),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm }) }));
vi.mock('../events', () => ({ useTeamEvents: () => {} }));
// 弹窗外壳借 workflows/parts，它顺带引的任务选择器会拉起整套 i18n，这里不需要
vi.mock('../issues/pickers', () => ({ useStatusLabel: () => (k: string) => k }));
vi.mock('../nav', () => ({ useTeamSpaceId: () => 's1', teamPath: (s: string, p = '') => `/team/${s}/${p}` }));
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), teamApi: api }));
vi.mock('../spaces/useSpace', () => ({
  useSpace: () => ({ space: { id: 's1', role: space.role, settings: {} }, members: [], myId: space.myId, refresh: vi.fn() }),
}));
// 模型选择器要 Server 目录，这里换成一个点了就选 Codex 的按钮
vi.mock('../employees/EmployeeForm', () => ({
  FormSection: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  EngineModelFields: ({ onChange }: { onChange: (p: { engine?: string; model?: string }) => void }) => (
    <button type="button" onClick={() => onChange({ engine: 'codex', model: 'gpt-x', effort: '' } as never)}>pick-codex</button>
  ),
}));

import { TemplatesSettings } from '../pages/settings/TemplatesSettings';
import { TeamApiError } from '../api';
import { teamQueryClient } from '../query/client';
import { InstallDialog } from '../templates/InstallDialog';
import {
  addMissing,
  buildRenames,
  canWithdraw,
  emptySelection,
  missingDeps,
  normalizeCreated,
  normalizePreview,
  renameProblems,
  type PreviewItem,
} from '../templates/model';
import { PublishDialog } from '../templates/PublishDialog';

const item = (over: Partial<PreviewItem>): PreviewItem => ({
  kind: 'employee', key: 'k1', name: 'Ada', conflict: false, ...over, new_name: over.new_name ?? over.name ?? 'Ada',
});

beforeEach(() => {
  teamQueryClient.clear();
  for (const fn of Object.values(api)) fn.mockReset();
  api.get.mockResolvedValue([]);
  api.post.mockResolvedValue({});
  confirm.mockClear();
  space.role = 'owner';
  space.myId = 'u1';
});

afterEach(cleanup);

describe('template model', () => {
  it('reads preview items tolerantly (plural kinds, missing new_name, junk rows)', () => {
    expect(
      normalizePreview([
        { kind: 'employees', key: 'e1', name: 'Ada', conflict: true, new_name: 'Ada 2' },
        { kind: 'skill', key: 's1', name: 'lint' },
        { kind: 'unknown', key: 'x' },
        null,
        { kind: 'squad' },
      ]),
    ).toEqual([
      { kind: 'employee', key: 'e1', name: 'Ada', new_name: 'Ada 2', conflict: true },
      { kind: 'skill', key: 's1', name: 'lint', new_name: 'lint', conflict: false },
    ]);
    expect(normalizePreview(undefined)).toEqual([]);
  });

  it('flags empty, still-taken and duplicate renames; untouched suggestions are fine', () => {
    const items = [
      item({ key: 'a', name: 'Ada', new_name: 'Ada 2', conflict: true }),
      item({ key: 'b', name: 'Bob', new_name: 'Bob 2', conflict: true }),
      item({ key: 'c', name: 'Cy', new_name: 'Cy', conflict: false }),
      item({ key: 'd', kind: 'skill', name: 'Bob', new_name: 'Bob', conflict: false }),
    ];
    expect(renameProblems(items, {})).toEqual({});
    expect(renameProblems(items, { a: '  ' })).toEqual({ a: 'empty' });
    expect(renameProblems(items, { a: ' ada ' })).toEqual({ a: 'taken' });
    // 和同类的另一项（含不撞名的）重名才算；不同类（skill 的 Bob）不算
    expect(renameProblems(items, { a: 'cy' })).toEqual({ a: 'duplicate' });
    expect(renameProblems(items, { a: 'Bob 2' })).toEqual({ a: 'duplicate', b: 'duplicate' });
    expect(renameProblems(items, { b: 'Bob' })).toEqual({ b: 'taken' });
  });

  it('sends a rename for every conflicting item, with the suggestion when untouched', () => {
    const items = [
      item({ key: 'a', name: 'Ada', new_name: 'Ada 2', conflict: true }),
      item({ key: 'b', name: 'Bob', new_name: 'Bob 2', conflict: true }),
      item({ key: 'c', name: 'Cy', conflict: false }),
    ];
    expect(buildRenames(items, { b: ' Robert ', c: 'ignored' })).toEqual({ a: 'Ada 2', b: 'Robert' });
  });

  it('reads the install result in all three shapes', () => {
    const preview = [item({ key: 'e1', name: 'Ada', new_name: 'Ada 2', conflict: true }), item({ key: 'p1', kind: 'project', name: 'Chip' })];
    expect(normalizeCreated([{ kind: 'employee', id: 'u9', name: 'Ada 2' }])).toEqual([{ kind: 'employee', id: 'u9', name: 'Ada 2' }]);
    expect(normalizeCreated({ projects: [{ id: 'p9', title: 'Chip' }] })).toEqual([{ kind: 'project', id: 'p9', name: 'Chip' }]);
    expect(normalizeCreated({ employees: { e1: 'u9' }, projects: { p1: 'p9' } }, preview, { e1: 'Robert' })).toEqual([
      { kind: 'employee', id: 'u9', name: 'Robert' },
      { kind: 'project', id: 'p9', name: 'Chip' },
    ]);
    expect(normalizeCreated(null)).toEqual([]);
  });

  it('withdraw is allowed when the server says so, otherwise only for my own templates', () => {
    expect(canWithdraw({ id: 't', name: 'x', published_by: 'u1' }, 'u1')).toBe(true);
    expect(canWithdraw({ id: 't', name: 'x', published_by: 'u2' }, 'u1')).toBe(false);
    expect(canWithdraw({ id: 't', name: 'x', published_by: 'u2', can_withdraw: true }, 'u1')).toBe(true);
    expect(canWithdraw({ id: 't', name: 'x', published_by: 'u1', can_withdraw: false }, 'u1')).toBe(false);
    expect(canWithdraw({ id: 't', name: 'x', published_by: 'u1' }, null)).toBe(false);
  });

  it('lists missing dependencies of checked items and adds them', () => {
    const deps = [
      { kind: 'employee' as const, id: 'e1', name: 'Ada', needs: [{ kind: 'skill' as const, id: 's1', name: 'lint' }, { kind: 'skill' as const, id: 's2', name: 'fmt' }] },
      { kind: 'squad' as const, id: 'q1', name: 'Crew', needs: [{ kind: 'employee' as const, id: 'e2', name: 'Bob' }] },
    ];
    const sel = { ...emptySelection(), employee: ['e1'], skill: ['s2'] };
    const missing = missingDeps(deps, sel);
    expect(missing).toEqual([{ ...deps[0], needs: [{ kind: 'skill', id: 's1', name: 'lint' }] }]);
    expect(missingDeps(deps, addMissing(sel, missing))).toEqual([]);
  });
});

describe('TemplatesSettings', () => {
  const templates = [
    { id: 't1', name: 'Mine', published_by: 'u1', published_by_name: 'Me', source_space_name: 'Chip', summary: { employees: 2 }, install_count: 3 },
    { id: 't2', name: 'Theirs', published_by: 'u2', published_by_name: 'Bob' },
  ];
  const detail = {
    ...templates[0],
    content: { employees: [{ key: 'e1', name: 'Ada' }, { key: 'e2', name: 'Grace' }], skills: [{ key: 's1', name: 'lint' }] },
  };
  const serveLibrary = (list: unknown[] = templates) =>
    api.get.mockImplementation(async (path: string) => (path === '/team/v1/templates' ? list : path === '/team/v1/templates/t1' ? detail : {}));
  const renderPage = () =>
    render(<MemoryRouter initialEntries={['/team/s1/settings?tab=templates']}><TemplatesSettings /></MemoryRouter>);
  const open = async (name: string) => {
    fireEvent.click(await screen.findByRole('button', { name }));
    return within(await screen.findByRole('dialog', { name }));
  };

  it('lists the library and opens a template to see everything in it', async () => {
    serveLibrary();
    renderPage();
    const row = await screen.findByRole('button', { name: 'Mine' });
    expect(row.textContent).toContain('count.employee(2)');
    expect(row.textContent).toContain('card.from(Chip)');
    const drawer = await open('Mine');
    expect(await drawer.findByText('Ada')).toBeTruthy();
    expect(drawer.getByText('Grace')).toBeTruthy();
    expect(within(drawer.getByRole('region', { name: 'kinds.skill' })).getByText('lint')).toBeTruthy();
    expect(api.get).toHaveBeenCalledWith('/team/v1/templates/t1');
  });

  it('owner installs from the drawer; withdraw only on own templates', async () => {
    serveLibrary();
    renderPage();
    expect(await screen.findByRole('button', { name: 'publish.open' })).toBeTruthy();
    const mine = await open('Mine');
    expect(mine.getByRole('button', { name: 'library.withdraw' })).toBeTruthy();
    fireEvent.click(mine.getByRole('button', { name: 'library.install' }));
    expect(await screen.findByRole('dialog', { name: 'install.title(Mine)' })).toBeTruthy();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const theirs = await open('Theirs');
    expect(theirs.queryByRole('button', { name: 'library.withdraw' })).toBeNull();
    expect(theirs.getByRole('button', { name: 'library.install' })).toBeTruthy();
  });

  it('plain members only browse: no publish, no install, a hint why', async () => {
    space.role = 'member';
    serveLibrary();
    renderPage();
    const drawer = await open('Mine');
    expect(screen.queryByRole('button', { name: 'publish.open' })).toBeNull();
    expect(drawer.queryByRole('button', { name: 'library.install' })).toBeNull();
    expect(drawer.getByText('detail.memberHint')).toBeTruthy();
  });

  it('withdraw asks first and only calls the API when confirmed', async () => {
    serveLibrary();
    renderPage();
    const drawer = await open('Mine');
    confirm.mockResolvedValueOnce(false);
    fireEvent.click(drawer.getByRole('button', { name: 'library.withdraw' }));
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(api.post).not.toHaveBeenCalled();
    fireEvent.click(drawer.getByRole('button', { name: 'library.withdraw' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/templates/t1/withdraw', {}));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Mine' })).toBeNull());
  });

  it('searches the library once it has six or more templates', async () => {
    serveLibrary(Array.from({ length: 6 }, (_, i) => ({ id: `x${i}`, name: `Kit ${i}`, description: i === 3 ? 'chip team' : '' })));
    renderPage();
    await screen.findByRole('button', { name: 'Kit 5' });
    fireEvent.change(screen.getByLabelText('library.search'), { target: { value: 'CHIP' } });
    expect(screen.getByRole('button', { name: 'Kit 3' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Kit 5' })).toBeNull();
    fireEvent.change(screen.getByLabelText('library.search'), { target: { value: 'nothing' } });
    expect(screen.getByText('library.noMatch')).toBeTruthy();
  });
});

describe('PublishDialog', () => {
  it('warns about unchecked Skills of a checked employee, adds them, and publishes the ids', async () => {
    api.get.mockImplementation(async (path: string) => {
      if (path.endsWith('/employees')) return [{ id: 'e1', name: 'Ada', skills: [{ id: 'sk1', name: 'lint' }] }];
      if (path.endsWith('/skills')) return [{ id: 'sk1', name: 'lint' }];
      return [];
    });
    render(<PublishDialog spaceId="s1" open onOpenChange={() => {}} />);
    const ada = await screen.findByRole('checkbox', { name: 'Ada' });
    expect(screen.getByRole('button', { name: 'publish.submit' })).toHaveProperty('disabled', true);
    expect(screen.getByText('publish.needName')).toBeTruthy();
    expect(screen.getByText(/publish\.excluded/)).toBeTruthy();

    fireEvent.click(ada);
    expect(screen.getByTestId('template-missing-deps').textContent).toContain('publish.deps.employee(Ada,lint)');
    fireEvent.click(screen.getByRole('button', { name: 'publish.addDeps' }));
    expect(screen.queryByTestId('template-missing-deps')).toBeNull();
    expect(screen.getByRole('checkbox', { name: 'lint' })).toHaveProperty('checked', true);

    fireEvent.change(screen.getByLabelText('publish.name'), { target: { value: ' Crew ' } });
    fireEvent.click(screen.getByRole('button', { name: 'publish.submit' }));
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/team/v1/spaces/s1/templates', {
        name: 'Crew', description: '', employee_ids: ['e1'], skill_ids: ['sk1'], squad_ids: [], project_ids: [], autopilot_ids: [], goal_ids: [],
      }),
    );
  });
});

describe('PublishDialog failures', () => {
  it('a failed catalog shows the failure state and retry refetches', async () => {
    api.get.mockRejectedValue(new Error('boom'));
    render(<PublishDialog spaceId="s1" open onOpenChange={() => {}} />);
    const retry = await screen.findByRole('button', { name: 'state.retry' });
    expect(screen.queryByText('publish.nothing')).toBeNull();
    api.get.mockResolvedValue([]);
    fireEvent.click(retry);
    expect(await screen.findByText('publish.nothing')).toBeTruthy();
  });

  it('template_incomplete from the server ticks the missing items and names them', async () => {
    api.get.mockImplementation(async (path: string) => {
      if (path.endsWith('/employees')) return [{ id: 'e1', name: 'Ada', skills: [] }];
      if (path.endsWith('/skills')) return [{ id: 'sk1', name: 'lint' }];
      return [];
    });
    api.post.mockRejectedValueOnce(
      new TeamApiError('incomplete', 'template_incomplete', 422, {
        missing: [{ kind: 'skill', id: 'sk1', name: 'lint', required_by: { kind: 'employee', id: 'e1', name: 'Ada' } }],
      }),
    );
    render(<PublishDialog spaceId="s1" open onOpenChange={() => {}} />);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Ada' }));
    fireEvent.change(screen.getByLabelText('publish.name'), { target: { value: 'Crew' } });
    fireEvent.click(screen.getByRole('button', { name: 'publish.submit' }));
    expect((await screen.findByRole('alert')).textContent).toBe('errors.template_incomplete(lint)');
    expect(screen.getByRole('checkbox', { name: 'lint' })).toHaveProperty('checked', true);
  });
});

describe('InstallDialog', () => {
  it('previews, renames a clash, picks the engine, installs and links to the new employee', async () => {
    api.post.mockImplementation(async (path: string) => {
      if (path.endsWith('/preview'))
        return { items: [
          { kind: 'employee', key: 'e1', name: 'Ada', new_name: 'Ada 2', conflict: true },
          { kind: 'autopilot', key: 'a1', name: 'Nightly', new_name: 'Nightly', conflict: false },
        ] };
      if (path.endsWith('/install')) return { created: { employees: { e1: 'u-new' }, autopilots: [{ id: 'ap-new', title: 'Nightly' }] } };
      return {};
    });
    render(
      <MemoryRouter>
        <InstallDialog spaceId="s1" template={{ id: 't1', name: 'Crew' }} open onOpenChange={() => {}} />
      </MemoryRouter>,
    );
    const rename = await screen.findByLabelText('install.renameLabel(Ada)');
    expect(rename).toHaveProperty('value', 'Ada 2');
    expect(api.post).toHaveBeenCalledWith('/team/v1/templates/t1/preview', { space_id: 's1' });

    fireEvent.change(rename, { target: { value: 'Ada' } });
    expect(screen.getByText('install.problem.taken')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'install.submit' })).toHaveProperty('disabled', true);
    fireEvent.change(rename, { target: { value: 'Ada Lovelace' } });

    fireEvent.click(screen.getByRole('button', { name: 'pick-codex' }));
    fireEvent.click(screen.getByRole('button', { name: 'install.submit' }));
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith('/team/v1/templates/t1/install', {
        space_id: 's1', engine: 'codex', model: 'gpt-x', effort: '', renames: { e1: 'Ada Lovelace' },
      }),
    );
    expect(await screen.findByRole('button', { name: 'install.openItem(Ada Lovelace)' })).toBeTruthy();
    expect(screen.getByText('install.autopilotsPaused')).toBeTruthy();
    expect(screen.getByText('install.fillEnv')).toBeTruthy();
  });

  it('without a template it starts from the library', async () => {
    api.get.mockResolvedValue([{ id: 't1', name: 'Crew' }]);
    api.post.mockResolvedValue({ items: [] });
    render(
      <MemoryRouter>
        <InstallDialog spaceId="s1" template={null} open onOpenChange={() => {}} />
      </MemoryRouter>,
    );
    const card = await screen.findByRole('group', { name: 'Crew' });
    fireEvent.click(within(card).getByRole('button', { name: 'install.pick' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/team/v1/templates/t1/preview', { space_id: 's1' }));
    expect(screen.getByRole('button', { name: 'install.back' })).toBeTruthy();
  });
});
