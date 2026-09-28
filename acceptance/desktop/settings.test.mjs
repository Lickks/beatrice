// 设置：D-21 新增 MCP 服务器后出现在列表里（切走再回来仍在），删掉后消失。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { acc, accName, app, closeMenus, detach, go, node } from './desktop.mjs';

let page;
before(async () => { ({ page } = await app()); });
after(detach);

const TOOLS = '#/settings?tab=builtin-tools';

test(acc.case('D-21', '设置里新增 MCP 服务器，保存后出现在列表里'), async () => {
  const name = accName('mcp');
  await closeMenus(page);
  await go(page, TOOLS);
  // 弹窗标题也叫「添加 MCP 服务器」，只点页面上看得见的那个入口。
  await page.getByText('添加 MCP 服务器', { exact: true }).filter({ visible: true }).first().click();
  await page.getByPlaceholder('例如 我的工具箱').fill(name);
  await page.getByPlaceholder('https://example.com/mcp').fill('http://127.0.0.1:9/acc-mcp');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  const row = page.getByText(name, { exact: true }).first();
  try {
    await row.waitFor();
    // 切走再回来仍在：不是只停留在弹窗的本地状态里。
    await go(page, '#/cc-agent/new');
    await go(page, TOOLS);
    await row.waitFor();
  } finally {
    await closeMenus(page);
    await go(page, TOOLS);
    if (await row.waitFor({ timeout: 3000 }).then(() => true, () => false)) {
      const line = page.locator('div').filter({ has: row }).filter({ has: page.getByRole('button', { name: '删除' }) }).last();
      await line.getByRole('button', { name: '删除' }).click();
      await page.getByRole('alertdialog').getByRole('button', { name: '删除' }).click();
      await row.waitFor({ state: 'detached' });
    }
  }
});

test(acc.case('D-22', '设置「远程连接」显示 Server 上登记的 SSH 主机'), async () => {
  const hosts = (await (await node()).must('ssh_host_list')).hosts ?? [];
  assert.ok(hosts.length > 0, '准备失败：marcus 名下 Server 上没有登记任何 SSH 主机');
  await closeMenus(page);
  await go(page, '#/settings?tab=remote-control');
  for (const h of hosts) {
    await page.getByText(h.label ?? h.name ?? h.id, { exact: true }).first().waitFor();
    await page.getByText(`${h.user}@${h.host}:${h.port}`, { exact: false }).first().waitFor();
  }
});

/** 统计卡上的整数：从标签往上找到带数字的卡片。 */
async function cardNumber(label) {
  const text = await page.getByText(label, { exact: true }).first().evaluate((el) => {
    let e = el;
    for (let i = 0; i < 5 && e; i += 1, e = e.parentElement) {
      const rest = e.innerText.replace(el.innerText, '');
      if (/\d/.test(rest)) return rest;
    }
    return '';
  });
  return Number(text.replace(/[,，\s]/g, '').match(/\d+/)?.[0] ?? NaN);
}

test(acc.case('D-27', '设置页用量与 Server 接口返回的一致'), async () => {
  const n = await node();
  const sum = async (key) => ((await n.must('operator_usage', { days: 30, slim: true })).daily ?? [])
    .reduce((a, d) => a + (d[key] ?? 0), 0);
  await closeMenus(page);
  await go(page, '#/settings?tab=billing');
  await page.getByText('最近 30 天', { exact: true }).first().click();
  for (const [label, key] of [['会话数量', 'sessions'], ['消息数量', 'turns']]) {
    const before = await sum(key);
    let shown = NaN;
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !(shown >= before)) {
      shown = await cardNumber(label);
      await page.waitForTimeout(300);
    }
    const after = await sum(key);
    // 其他用例可能同时产生用量：界面上的数落在读界面前后两次 Server 值之间即可。
    assert.ok(shown >= before && shown <= after, `「${label}」界面显示 ${shown}，Server 最近 30 天为 ${before}~${after}`);
  }
});
