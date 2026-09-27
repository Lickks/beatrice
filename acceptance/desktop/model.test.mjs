// 模型选择：D-13 下拉按引擎给出该引擎的模型、搜索能过滤。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { acc, app, closeMenus, detach, go, node } from './desktop.mjs';

let page;
before(async () => { ({ page } = await app()); });
after(detach);

const ENGINES = { Claude: 'claude-code', Codex: 'codex' };

async function currentEngine() {
  const label = await page.getByRole('button', { name: /^选择引擎：/ }).getAttribute('aria-label');
  return label.replace('选择引擎：', '');
}

async function chooseEngine(name) {
  await closeMenus(page);
  await page.getByRole('button', { name: /^选择引擎：/ }).click();
  await page.locator('[role^="menuitem"],[role="option"]').filter({ hasText: new RegExp(`^${name}$`) }).first().click();
  await page.getByRole('button', { name: `选择引擎：${name}` }).waitFor();
}

async function openModels() {
  await closeMenus(page);
  await page.getByRole('button', { name: /^选择模型/ }).click();
  const list = page.getByRole('listbox');
  await list.waitFor();
  return list;
}

test(acc.case('D-13', '模型下拉按引擎给出该引擎的模型，搜索能过滤'), async () => {
  await go(page, '#/cc-agent/new');
  const original = await currentEngine();
  const n = await node();
  try {
    for (const [name, agent] of Object.entries(ENGINES)) {
      await chooseEngine(name);
      const expected = (await n.must('agent_capabilities', { agent })).availableModels.map((m) => m.displayName);
      assert.ok(expected.length > 0, `Server 上 ${name} 的模型目录不应为空`);

      const list = await openModels();
      const shown = (await list.getByRole('option').allInnerTexts()).map((t) => t.split('\n')[0].trim());
      for (const m of expected) {
        assert.ok(shown.some((s) => s.startsWith(m)), `${name} 下拉里应有 Server 目录里的模型 ${m}，实际：${shown.join(', ')}`);
      }
      assert.equal(shown.length, expected.length, `${name} 下拉的模型数应与 Server 目录一致，实际：${shown.join(', ')}`);

      // 搜索：输入其中一个模型名，只剩匹配的。
      const target = expected[expected.length - 1];
      await page.getByRole('textbox', { name: '搜索模型…' }).fill(target);
      const filtered = (await list.getByRole('option').allInnerTexts()).map((t) => t.split('\n')[0].trim());
      assert.ok(filtered.length >= 1 && filtered.every((s) => s.toLowerCase().includes(target.toLowerCase())),
        `搜索 ${target} 后应只剩匹配的模型，实际：${filtered.join(', ')}`);
      await closeMenus(page);
    }
  } finally {
    await chooseEngine(original);
  }
});
