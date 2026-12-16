// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('../../api', async (orig) => ({ ...(await orig<typeof import('../../api')>()), teamApi: api }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/components/new-chat/ModelSelector', () => ({ ModelSelector: () => null }));
vi.mock('@/hooks/useAwbRemoteCatalog', () => ({
  useAwbRemoteCatalog: () => ({ providers: [], capabilities: null, loading: false, error: null }),
}));

import { SkillChecklist } from '../EmployeeForm';

afterEach(cleanup);

describe('新建员工的 Skill 清单搜索', () => {
  it('按名称 / 说明 / 拼音筛，没命中给提示，已勾选的保留', async () => {
    api.get.mockResolvedValue([
      { id: 'sk1', name: 'review', description: 'Review code' },
      { id: 'sk2', name: 'lint', description: 'Style checks' },
      { id: 'sk3', name: '代码审查', description: '' },
    ]);
    const onChange = vi.fn();
    render(<SkillChecklist spaceId="s1" selected={['sk2']} onChange={onChange} />);
    const box = await screen.findByPlaceholderText('form.skillSearch');
    fireEvent.change(box, { target: { value: 'style' } });
    expect(screen.getByText('lint')).toBeTruthy();
    expect(screen.queryByText('review')).toBeNull();
    expect((screen.getByRole('switch') as HTMLButtonElement).getAttribute('aria-checked')).toBe('true');
    fireEvent.change(box, { target: { value: 'dmsc' } });
    expect(screen.getByText('代码审查')).toBeTruthy();
    fireEvent.change(box, { target: { value: 'zzz' } });
    expect(screen.getByText('form.skillNoMatch')).toBeTruthy();
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('逐层进入目录，跨目录搜索后恢复位置并保留勾选', async () => {
    api.get.mockImplementation(async (path: string) => path.endsWith('/skills/folders') ? [
      { id: 'dev', name: '开发', parent_id: null },
      { id: 'rtl', name: 'RTL 审查', parent_id: 'dev' },
    ] : [{ id: 'review', name: 'rtl-review', description: '检查改动', folder_id: 'rtl' }]);
    render(<SkillChecklist spaceId="folders-space" selected={['review']} onChange={vi.fn()} />);
    const dev = await screen.findByRole('button', { name: /开发/ });
    expect(screen.queryByText('rtl-review')).toBeNull();
    fireEvent.click(dev);
    expect(screen.getByRole('button', { name: 'RTL 审查' })).toBeTruthy();
    expect(screen.getByText('开发', { selector: '[aria-current=location]' })).toBeTruthy();

    const search = screen.getByPlaceholderText('form.skillSearch');
    fireEvent.change(search, { target: { value: '检查改动' } });
    expect(screen.getByText('开发 / RTL 审查 · 检查改动')).toBeTruthy();
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true');
    fireEvent.change(search, { target: { value: '' } });
    expect(screen.getByText('开发', { selector: '[aria-current=location]' })).toBeTruthy();
    expect(screen.queryByText('rtl-review')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'folders.review' }));
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true');
  });
});
