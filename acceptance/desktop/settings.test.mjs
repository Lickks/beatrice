// 设置：D-21 新增 MCP 服务器后出现在列表里（切走再回来仍在），删掉后消失。
import assert from 'node:assert/strict';
import { acc, accName, after, app, before, closeMenus, detach, go, node, test } from './desktop.mjs';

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

const USAGE = '#/settings?tab=usage';
const ENGINE_LABEL = { claude: 'claude-code', codex: 'codex' };

/** Server 上「用量历史」页的数据源（页面打开时读一次）。 */
async function usageHistory() {
  return (await node()).must('operator_usage', { days: 280, slim: true, history: true });
}

function dayKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 截至今天的近 30 天（含今天）。 */
function inLast30(day) {
  const now = new Date();
  return day >= dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 29)) && day <= dayKey(now);
}

function sumBy(rows, keyOf, pick = (r) => r.total_tokens) {
  const out = new Map();
  for (const r of rows) out.set(keyOf(r), (out.get(keyOf(r)) ?? 0) + pick(r));
  return out;
}

/** 紧凑 token 文本（512 / 43.8k / 7.1M）→ 它可能代表的整数区间。 */
function compactRange(text) {
  const m = text.trim().match(/^(\d+(?:\.\d)?)([kMB]?)$/);
  assert.ok(m, `不是 token 数：${JSON.stringify(text)}`);
  const unit = { '': 1, k: 1e3, M: 1e6, B: 1e9 }[m[2]];
  return m[2] ? [(Number(m[1]) - 0.05) * unit, (Number(m[1]) + 0.05) * unit] : [Number(m[1]), Number(m[1])];
}

/** 界面上的紧凑数落在读界面前后两次 Server 值之间（其他用例可能同时产生用量）。 */
function assertShows(text, before, after, what) {
  const [lo, hi] = compactRange(text);
  assert.ok(lo <= after && before <= hi, `${what}界面显示 ${text}，Server 为 ${before}~${after}`);
}

/** 用量历史页上标题为 title 的卡片。 */
function usageCard(title) {
  return page.locator('div.rounded-xl').filter({ has: page.getByText(title, { exact: true }) }).last();
}

/** 概览卡里标签为 label 的那一格的数值。 */
async function statValue(label) {
  const cell = usageCard('概览').locator('div').filter({ has: page.getByText(label, { exact: true }) }).last();
  return (await cell.locator('span').first().innerText()).trim();
}

async function openUsage() {
  await closeMenus(page);
  await go(page, USAGE);
  await usageCard('概览').waitFor();
}

/** 用量历史的日期框是自绘日历：点开，返回浮层定位。 */
async function openUsageCalendar() {
  await page.getByRole('button', { name: '日期', exact: true }).click();
  const cal = page.locator('[data-date-picker]');
  await cal.waitFor();
  return cal;
}

/** 翻到目标月份再点那一天（浮层默认停在本月）。 */
async function pickUsageDay(day) {
  const cal = await openUsageCalendar();
  for (let i = 0; i < 24 && !(await cal.locator(`[data-date="${day}"]`).count()); i++) {
    await cal.locator('button[aria-label="上个月"]').click();
  }
  await cal.locator(`[data-date="${day}"]`).click();
}

test(acc.case('D-27', '设置页用量历史与 Server 接口返回的一致'), async () => {
  const total = (h) => [...sumBy((h.daily_by_engine_model ?? []).filter((r) => inLast30(r.day)), () => 'all').values()][0] ?? 0;
  const byEngine = (h) => sumBy((h.daily_by_engine_model ?? []).filter((r) => inLast30(r.day)), (r) => r.engine);
  const before = await usageHistory();
  // 旧链接 ?tab=billing 也落到用量历史。
  await closeMenus(page);
  await go(page, '#/settings?tab=billing');
  await usageCard('概览').waitFor();
  await openUsage();
  const shownTotal = await statValue('最近 30 天 token');
  const agentCard = usageCard('按 Agent / harness');
  const shownByEngine = new Map();
  for (const engine of byEngine(before).keys()) {
    const row = agentCard.locator('tr').filter({ has: page.getByText(ENGINE_LABEL[engine], { exact: true }) });
    shownByEngine.set(engine, (await row.locator('td').nth(1).innerText()).trim());
  }
  const after = await usageHistory();
  assertShows(shownTotal, total(before), total(after), '「最近 30 天 token」');
  for (const [engine, text] of shownByEngine) {
    assertShows(text, byEngine(before).get(engine) ?? 0, byEngine(after).get(engine) ?? 0, `「按 Agent」${ENGINE_LABEL[engine]} 行`);
  }
});

test(acc.case('D-60', '用量历史选定某一天，概览显示那一天的 token'), async () => {
  const today = dayKey(new Date());
  const days = sumBy((await usageHistory()).daily_by_engine_model ?? [], (r) => r.day);
  const day = [...days.keys()].filter((d) => d < today && days.get(d) > 0).sort().pop();
  assert.ok(day, '准备失败：marcus 在 Server 上今天以前没有任何用量');
  await openUsage();
  await pickUsageDay(day);
  const label = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'short', day: 'numeric' })
    .format(new Date(`${day}T12:00:00`));
  await page.getByText(`${label} token`, { exact: true }).first().waitFor();
  // 过去的某一天不会再有新用量，前后两次读数相同。
  assertShows(await statValue(`${label} token`), days.get(day), days.get(day), `${day} 的 token`);
});

test(acc.case('D-2099', '用量历史的日期框是自绘日历：今天之后的日子置灰点不了，选中的日子显示在框里，「无日期」清掉它'), async () => {
  await openUsage();
  const cal = await openUsageCalendar();
  const future = dayKey(new Date(Date.now() + 86_400_000));
  for (let i = 0; i < 2 && !(await cal.locator(`[data-date="${future}"]`).count()); i++) {
    await cal.locator('button[aria-label="下个月"]').click();
  }
  assert.ok(await cal.locator(`[data-date="${future}"]`).isDisabled(), `${future} 没有置灰`);
  const past = dayKey(new Date(Date.now() - 86_400_000));
  await pickUsageDay(past);
  const trigger = page.getByRole('button', { name: '日期', exact: true });
  assert.ok((await trigger.textContent()).includes(past.replaceAll('-', '/')), '选中的日子没显示在日期框里');
  await openUsageCalendar();
  await page.locator('[data-date-empty]').click();
  assert.ok((await trigger.textContent()).includes('无日期'), '「无日期」没有清掉选中的日子');
});

test(acc.case('D-61', '用量历史「最耗 token 的任务」与 Server 按会话的用量一致'), async () => {
  const bySession = (h) => sumBy((h.task_daily ?? []).filter((r) => inLast30(r.day)), (r) => r.session_id);
  const before = bySession(await usageHistory());
  const [top] = [...before.entries()].sort((a, b) => b[1] - a[1]);
  assert.ok(top, '准备失败：marcus 近 30 天在 Server 上没有任何会话用量');
  await openUsage();
  const card = usageCard('最耗 token 的任务');
  const topRow = card.locator(`tr[data-task-key="${top[0]}"]`);
  const shown = (await topRow.locator('td').nth(3).innerText()).trim();
  const after = bySession(await usageHistory());
  assertShows(shown, top[1], after.get(top[0]) ?? top[1], '第一名会话的 token ');
  const rows = await card.locator('tbody tr').count();
  assert.ok(rows >= Math.min(8, before.size) && rows <= Math.min(8, after.size), `表里有 ${rows} 个会话，Server 为 ${before.size}~${after.size} 个（最多显示 8 个）`);
});

test(acc.case('D-66', '用量历史任务表的供应商与 Server 记下的认证模式对应'), async () => {
  const label = (t) => {
    if (t.auth_mode === 'claude_subscription') return t.engine === 'codex' ? 'ChatGPT' : 'Anthropic';
    if (t.auth_mode === 'gateway') return 'Beatrice';
    return '—';
  };
  const h = await usageHistory();
  const tokens = sumBy((h.task_daily ?? []).filter((r) => inLast30(r.day)), (r) => r.session_id);
  const top = [...tokens.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([sid]) => sid);
  assert.ok(top.length > 0, '准备失败：marcus 近 30 天在 Server 上没有任何会话用量');
  const meta = new Map((h.tasks ?? []).map((t) => [t.session_id, t]));
  await openUsage();
  const card = usageCard('最耗 token 的任务');
  for (const sid of top) {
    const row = card.locator(`tr[data-task-key="${sid}"]`);
    if (!(await row.count())) continue; // 读数之间别的用例产生了用量，排名变了
    const shown = (await row.locator('td').nth(2).innerText()).trim();
    assert.equal(shown, label(meta.get(sid)), `会话 ${sid} 的供应商`);
  }
});

/** 模型目录里某个引擎的分段按钮（标签后面跟着模型数）。 */
function engineTab(label) {
  return page.getByRole('tab', { name: new RegExp(`^${label}`) }).first();
}

test(acc.case('D-67', '模型目录按引擎分开，来源只写 Beatrice / Anthropic / ChatGPT'), async () => {
  const n = await node();
  await closeMenus(page);
  await go(page, '#/settings?tab=providers');
  await page.getByText('模型目录', { exact: true }).first().waitFor();
  for (const [agent, label, official] of [['claude-code', 'Claude', 'Anthropic'], ['codex', 'Codex', 'ChatGPT']]) {
    const caps = await n.must('agent_capabilities', { agent });
    const models = caps.availableModels ?? [];
    assert.ok(models.length > 0, `准备失败：Server 上 ${label} 的模型目录是空的`);
    await engineTab(label).click();
    const table = page.locator('table').filter({ has: page.getByText('推理强度', { exact: true }) }).first();
    await table.waitFor();
    for (const m of models) {
      await table.locator('td').getByText(m.displayName ?? m.id, { exact: true }).first().waitFor({ timeout: 10_000 });
    }
    assert.equal(await table.locator('tr').count(), models.length + 1, `${label} 列出的模型数与 Server 不一致`);
    const source = caps.auth_mode === 'gateway' || String(caps.source).startsWith('gateway') ? 'Beatrice' : official;
    await page.getByText(`来源: ${source}`, { exact: true }).first().waitFor();
    assert.equal(await page.getByText(/来源: (gateway|anthropic|chatgpt|static|subscription)/).count(), 0, `${label} 来源显示了原始字段`);
    assert.equal(await table.getByText('模式', { exact: true }).count(), 0, `${label} 仍有「模式」列`);
  }
});

test(acc.case('D-68', '设置页右侧贴标题栏起排，返回箭头是带提示的圆形按钮'), async () => {
  await closeMenus(page);
  await go(page, '#/settings?tab=general');
  const main = page.getByRole('main', { name: '应用设置' });
  const title = main.getByRole('heading', { name: '应用设置', exact: true });
  const nav = page.locator('#settings-tab-general');
  const firstSection = page.locator('#settings-panel-general > section').first();
  await firstSection.waitFor();
  const [t, n, s, m] = await Promise.all([title, nav, firstSection, main].map((l) => l.boundingBox()));
  assert.ok(t.y + t.height <= n.y, '左侧「应用设置」大标题不在导航上方');
  assert.ok(s.y < n.y - 30, `右侧第一个分区（y=${s.y}）没有贴顶，仍和「通用」（y=${n.y}）对齐`);
  assert.ok(s.y >= m.y, '右侧内容钻到了设置页顶部之外');

  const back = main.getByRole('button', { name: '返回', exact: true });
  await back.hover();
  await page.getByRole('tooltip', { name: '返回' }).first().waitFor();
  await page.waitForTimeout(200); // 等底色过渡跑完
  const style = await back.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { bg: cs.backgroundColor, radius: parseFloat(cs.borderTopLeftRadius), w: el.offsetWidth, h: el.offsetHeight };
  });
  assert.notEqual(style.bg, 'rgba(0, 0, 0, 0)', '悬停时返回箭头背后没有底色');
  assert.ok(style.w === style.h && style.radius >= style.w / 2, `返回按钮不是圆形：${JSON.stringify(style)}`);

  await back.click();
  await page.waitForFunction(() => !location.hash.startsWith('#/settings'));
});

test(acc.case('D-69', '模型供应商、用量历史的标题下不再有说明小字'), async () => {
  await closeMenus(page);
  await go(page, '#/settings?tab=providers');
  await page.getByText('模型目录', { exact: true }).first().waitFor();
  await page.getByRole('tablist', { name: '引擎' }).first().waitFor();
  assert.equal(await page.getByText(/由 Beatrice Server 统一提供/).count(), 0, '模型目录仍有说明小字');
  await go(page, '#/settings?tab=usage');
  await page.getByText('时间范围', { exact: false }).first().waitFor();
  assert.equal(await page.getByText(/你在 Beatrice 里产生的 token 用量/).count(), 0, '用量历史仍有说明小字');
});

test(acc.case('D-70', '模型供应商、用量历史的标题和其他设置页落在同一高度'), async () => {
  const titleY = async (tab, name) => {
    await go(page, `#/settings?tab=${tab}`);
    const h = page.locator('[role="tabpanel"] h2').filter({ hasText: name }).first();
    await h.waitFor();
    await page.waitForTimeout(300); // 等分区淡入跑完
    return (await h.boundingBox()).y;
  };
  await closeMenus(page);
  const base = await titleY('shortcuts', '键盘快捷键');
  for (const [tab, name] of [['providers', '模型目录'], ['usage', '用量历史']]) {
    const y = await titleY(tab, name);
    assert.ok(Math.abs(y - base) <= 1, `${name} 标题 y=${y}，键盘快捷键标题 y=${base}`);
  }
});

test(acc.case('D-71', '设置各页标题文字顶部与标题下间距一致'), async () => {
  const measure = async (tab, name) => {
    await go(page, `#/settings?tab=${tab}`);
    const h = page.locator('[role="tabpanel"] h2').filter({ hasText: name }).first();
    await h.waitFor();
    await page.waitForTimeout(400); // 等分区淡入跑完
    return h.evaluate((el) => {
      const box = el.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(el);
      const glyphTop = range.getBoundingClientRect().top;
      // 标题下面第一块可见内容（与标题同一行、垂直居中在标题上的控件不算）
      const next = [...el.closest('[role="tabpanel"]').querySelectorAll('*')].find((n) => {
        const b = n.getBoundingClientRect();
        return b.height > 0 && b.top >= box.bottom - 0.5 && !el.contains(n);
      });
      return { glyphTop, gap: next ? next.getBoundingClientRect().top - box.bottom : null };
    });
  };
  await closeMenus(page);
  const base = await measure('shortcuts', '键盘快捷键');
  for (const [tab, name] of [['personalization', '个性化'], ['providers', '模型目录'], ['usage', '用量历史']]) {
    const m = await measure(tab, name);
    assert.ok(Math.abs(m.glyphTop - base.glyphTop) <= 1, `${name} 标题文字顶部 ${m.glyphTop}，键盘快捷键 ${base.glyphTop}`);
    assert.ok(m.gap !== null && Math.abs(m.gap - base.gap) <= 1, `${name} 标题下间距 ${m.gap}，键盘快捷键 ${base.gap}`);
  }
});

test(acc.case('D-73', '模型目录的引擎切换单独一行，整块可见不被裁切'), async () => {
  await closeMenus(page);
  await go(page, '#/settings?tab=providers');
  const title = page.locator('[role="tabpanel"] h2').filter({ hasText: '模型目录' }).first();
  const tabs = page.getByRole('tablist', { name: '引擎' }).first();
  await tabs.waitFor();
  await page.waitForTimeout(400); // 等分区淡入跑完
  const r = await tabs.evaluate((el) => {
    const box = el.getBoundingClientRect();
    // 往上找第一层会裁切的祖先（设置页滚动区），切换器不能伸出它的可视区
    let clip = el.parentElement;
    while (clip && getComputedStyle(clip).overflowY === 'visible') clip = clip.parentElement;
    const c = clip.getBoundingClientRect();
    return { top: box.top, bottom: box.bottom, clipTop: c.top, clipBottom: c.bottom };
  });
  const t = await title.boundingBox();
  assert.ok(r.top >= t.y + t.height, `引擎切换（top=${r.top}）没有单独在标题（bottom=${t.y + t.height}）下一行`);
  assert.ok(r.top >= r.clipTop && r.bottom <= r.clipBottom, `引擎切换被滚动区裁掉：${JSON.stringify(r)}`);
});

test(acc.case('D-74', '模型目录正常时不显示「已连接」，来源和引擎切换同一行'), async () => {
  await closeMenus(page);
  await go(page, '#/settings?tab=providers');
  const tabs = page.getByRole('tablist', { name: '引擎' }).first();
  await page.locator('table').filter({ has: page.getByText('推理强度', { exact: true }) }).first().waitFor();
  const source = page.getByText(/^来源: (Beatrice|Anthropic|ChatGPT)$/).first();
  await source.waitFor();
  await page.waitForTimeout(400); // 等分区淡入跑完
  assert.equal(await page.locator('[role="tabpanel"]').getByText('已连接', { exact: true }).count(), 0, '模型目录仍显示「已连接」');
  const [s, t] = await Promise.all([source.boundingBox(), tabs.boundingBox()]);
  const mid = (b) => b.y + b.height / 2;
  assert.ok(Math.abs(mid(s) - mid(t)) <= 2, `来源（y=${mid(s)}）和引擎切换（y=${mid(t)}）不在同一行`);
  assert.ok(s.x + s.width <= t.x, '来源没有在引擎切换左边');
});
