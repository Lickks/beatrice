// Team · 任务详情里的导航（桌面）：D-840 任务内查找 Ctrl+F；D-841 快捷跳转小地图；D-842 回到任务滚回原位置；D-843 任务列表返回原位置。
// D-844 右栏拖宽并记住。
// 团队空间、数字员工、任务、评论经控制面对外接口准备，收尾删掉；改过的本机显示偏好（右栏宽度、子任务行属性）放回原值。
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { acc, accName, admin, after, app, before, CP_URL, detach, go, PASSWORD, press, test, USER } from './desktop.mjs';

let page;
let me;
const cleanups = [];

async function api(method, path, { token = me?.token, body } = {}) {
  const res = await fetch(`${CP_URL}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) throw new Error(`${method} ${path} 失败: ${res.status} ${JSON.stringify(json).slice(0, 300)}`);
  return json.result;
}

async function login(username, password) {
  const r = await api('POST', '/auth/login', { token: null, body: { username, password } });
  return { token: String(r.node_token), userId: String(r.user.id) };
}

async function createSpace({ verifyCleanup = false } = {}) {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  cleanups.push(async () => {
    await api('DELETE', `/team/v1/spaces/${space.id}`);
    if (verifyCleanup) {
      const spaces = await api('GET', '/team/v1/spaces');
      assert.ok(!spaces.some(({ id }) => id === space.id), '隔离空间仍在空间列表中：' + space.id);
      console.log('[D-2816 / C-001] 已核对隔离空间删除', space.id);
    }
  });
  return space;
}

const createIssue = (space, body = {}) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), ...body } });
const postComment = (issue, content, parent_id) => api('POST', `/team/v1/issues/${issue.id}/comments`, { body: { content, parent_id } });

async function capture(name) {
  if (process.env.ACC_REPORT_PATH) {
    await page.screenshot({ path: join(dirname(process.env.ACC_REPORT_PATH), name + '.png') });
  }
}

function findHighlights(key) {
  return page.evaluate((name) => Array.from(CSS.highlights?.get(name) ?? [], (range) => {
    const element = range.startContainer.parentElement;
    const rect = range.getBoundingClientRect();
    const view = element?.closest('[data-team-page-body]')?.getBoundingClientRect();
    const dock = document.querySelector('[data-comment-dock][data-sticky]')?.getBoundingClientRect();
    const comment = element?.closest('[data-comment-id]')?.getAttribute('data-comment-id') ?? null;
    return {
      text: range.toString(),
      comment,
      region: comment ? '评论' : element?.closest('[data-outline="overview"]') ? '标题'
        : element?.closest('[contenteditable="true"][aria-label="添加描述（支持 Markdown）…"]') ? '描述' : '其他',
      line: element?.textContent?.slice(0, 100),
      visible: !!view && rect.height > 0 && rect.top >= view.top &&
        rect.bottom <= Math.min(view.bottom, dock?.top ?? view.bottom),
    };
  }), key);
}

async function longDiscussion(space) {
  const issue = await createIssue(space);
  const root = await postComment(issue, 'acc 长讨论');
  const replies = [];
  for (let i = 0; i < 30; i += 1) {
    const lines = i % 5 === 0 ? Array.from({ length: 40 }, (_, line) => '测试长回复第 ' + line + ' 行') : ['短回复。'.repeat(99)];
    if (i === 10) lines[30] += ' accitka39first';
    if (i === 25) lines[30] += ' accitka39second';
    replies.push(await postComment(issue, ['acc 复测回复 ' + i, ...lines].join('\n\n'), root.id));
  }
  return { issue, root, replies };
}

function replyCard(reply) {
  return page.locator(`[data-comment-id="${reply.id}"]`);
}

async function readingPosition(reply) {
  const [view, card] = await Promise.all([body().boundingBox(), replyCard(reply).boundingBox()]);
  return view && card && card.y < view.y + view.height && card.y + card.height > view.y
    ? card.y - view.y : null;
}

async function assertReplyOffscreen(reply) {
  const anchor = page.locator(`[data-reply-anchor="${reply.id}"]`);
  await anchor.waitFor({ state: 'attached' });
  const [view, bounds] = await Promise.all([body().boundingBox(), anchor.boundingBox()]);
  assert.ok(view && bounds, '点击前需要可测量的回复锚点和视口');
  assert.ok(bounds.y >= view.y + view.height || bounds.y + bounds.height <= view.y, '点击前目标回复应在视口外');
}

async function stableReadingPosition(reply) {
  const samples = [];
  await until(async () => {
    const position = await readingPosition(reply);
    if (position === null) samples.length = 0;
    else samples.push(position);
    if (samples.length > 5) samples.shift();
    return samples.length === 5 && Math.max(...samples) - Math.min(...samples) <= 2;
  }, '回复位置未连续稳定');
  return samples;
}

async function until(pred, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await pred();
    if (last) return last;
    await page.waitForTimeout(300);
  }
  assert.fail(label);
}

async function openIssue(space, issue) {
  await go(page, `#/team/${space.id}/issues/${issue.id}`);
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
}

/** 本机显示偏好：先记下原值，收尾放回 */
async function keepLocal(key) {
  const old = await page.evaluate((k) => localStorage.getItem(k), key);
  cleanups.push(() => page.evaluate(([k, v]) => (v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v)), [key, old]));
}

const body = () => page.locator('[data-team-page-body]');
const scrollTop = (loc) => loc.evaluate((el) => el.scrollTop);
async function scrollTo(loc, top) {
  await loc.evaluate((el, t) => {
    el.scrollTop = t;
    el.dispatchEvent(new Event('scroll'));
  }, top);
}

/** 一个有 n 条讨论的任务（第一条带两条回复），讨论写得多一点，正文栏要滚动 */
async function issueWithThreads(space, n) {
  const issue = await createIssue(space, { description: 'acc 小地图' });
  const roots = [];
  for (let i = 1; i <= n; i += 1) roots.push(await postComment(issue, `acc 讨论 ${i}\n\n第二段\n\n第三段`));
  await postComment(issue, 'acc 回复 a', roots[0].id);
  await postComment(issue, 'acc 回复 b', roots[0].id);
  return { issue, roots };
}

const chooseMode = async (name) => {
  await page.getByRole('button', { name: /^视图：/ }).click(); // radix 菜单用真实点击打开
  await press(page.getByRole('menuitemradio', { name, exact: true }));
};

before(async () => {
  ({ page } = await app());
  me = await login(USER, PASSWORD);
});
after(async () => {
  const errors = [];
  for (const fn of cleanups) {
    try {
      await fn();
    } catch (error) {
      errors.push(error);
    }
  }
  try {
    if (page) await go(page, '#/cc-agent');
  } finally {
    await detach();
  }
  if (errors.length) throw new AggregateError(errors, '收尾失败');
});

test(acc.case('D-840', '任务内查找：Ctrl+F 出查找条，标题 / 描述 / 折叠的长评论 / 已解决讨论的回复都算，收起的跟着展开，Enter 下一个，Esc 关掉恢复'), async () => {
  const space = await createSpace();
  const needle = 'acczhaozi';
  const issue = await createIssue(space, { title: `${accName('issue')} ${needle} 标题`, description: `描述里有 ${needle}` });
  const long = await postComment(issue, Array.from({ length: 40 }, (_, i) => (i === 30 ? `第 30 行 ${needle}` : `第 ${i} 行`)).join('\n'));
  const root = await postComment(issue, 'acc 已解决的讨论');
  await postComment(issue, 'acc 回复一', root.id);
  const hidden = await postComment(issue, `acc 回复 ${needle}`, root.id);
  await api('POST', `/team/v1/comments/${root.id}/resolve`);
  const issuePath = `/team/v1/issues/${issue.id}`;
  const [saved, comments] = await Promise.all([api('GET', issuePath), api('GET', issuePath + '/comments')]);
  const fixtures = {
    title: saved.title?.includes(needle) ?? false,
    description: saved.description?.includes(needle) ?? false,
    longComment: comments.some((comment) => comment.id === long.id && comment.content.includes(needle)),
    resolvedReply: comments.some((comment) => comment.id === hidden.id && comment.content.includes(needle)),
  };
  console.log('[D-840] 已保存夹具', JSON.stringify(fixtures));
  assert.ok(Object.values(fixtures).every(Boolean), '四处查找夹具须全部保存');
  await openIssue(space, issue);
  const longBody = page.locator(`[data-comment-content="${long.id}"]`);
  const longPreview = page.locator(`[data-comment-preview="${long.id}"]`);
  const reply = page.locator(`[data-comment-id="${hidden.id}"]`);
  const resolvedBar = page.locator(`[data-thread="${root.id}"] [data-resolved-bar]`);
  await longPreview.waitFor();
  await resolvedBar.waitFor();
  assert.equal(await reply.count(), 0, '已解决讨论的回复一开始就露出来了');

  await page.keyboard.press('Control+F');
  const bar = page.locator('[data-issue-find]');
  const input = bar.getByPlaceholder('查找…');
  await input.waitFor();
  await input.fill(needle);
  const counter = bar.locator('[aria-live="polite"]');
  const failures = [];
  await until(async () => (await counter.textContent()) === '1/4', '四处命中未全部出现').catch(() => {
    failures.push('四处命中未全部出现');
  });
  const initialCount = await counter.textContent();
  console.log('[D-840] 初始计数', initialCount, '高亮', JSON.stringify(await findHighlights('team-issue-find')),
    '长评论 ID', long.id, '已解决回复 ID', hidden.id);
  await capture('ITKA-39_D-840_01_四处命中计数');
  try {
    const hits = await api('GET', issuePath + '/timeline/search?q=' + encodeURIComponent(needle));
    console.log('[D-840] 评论搜索独立回读', JSON.stringify(hits.map(({
      id, thread_root_id, thread_resolved, conclusion_comment_id, thread_is_quick_action,
    }) => ({ id, thread_root_id, thread_resolved, conclusion_comment_id, thread_is_quick_action }))));
  } catch (error) {
    failures.push('无法独立回读评论搜索：' + error.message);
  }
  if (!failures.length) {
    await longBody.waitFor();
    await reply.waitFor();
  }
  await input.press('Enter');
  const expectedNext = '2/' + initialCount?.split('/')[1];
  let consecutive = 0;
  await until(async () => {
    consecutive = (await counter.textContent()) === expectedNext ? consecutive + 1 : 0;
    return consecutive >= 3;
  }, 'Enter 后计数未稳定在下一处').catch((error) => failures.push(error.message));
  const next = await counter.textContent();
  console.log('[D-840] Enter 后计数', next, '当前命中', JSON.stringify(await findHighlights('team-issue-find-active')));
  if (next !== expectedNext) failures.push('Enter 后预期 ' + expectedNext + '，实际 ' + next);
  await capture('ITKA-39_D-840_02_切换命中');
  if (initialCount === '1/4' && next === '2/4') {
    await input.press('Enter');
    await until(async () => (await counter.textContent()) === '3/4', '长评论命中序号未到 3/4');
    await input.press('Enter');
    await until(async () => {
      const [hit] = await findHighlights('team-issue-find-active');
      return (await counter.textContent()) === '4/4' && hit?.comment === hidden.id && hit.text === needle && hit.visible;
    }, '第四处命中未落到已解决回复正文');
    await capture('ITKA-39_D-840_04_已解决回复落点');
  }
  await input.press('Escape');
  await bar.waitFor({ state: 'detached' });
  await longBody.waitFor({ state: 'detached' });
  await longPreview.waitFor();
  await reply.waitFor({ state: 'detached' });
  await resolvedBar.waitFor();
  await until(async () => {
    const [all, active] = await Promise.all([findHighlights('team-issue-find'), findHighlights('team-issue-find-active')]);
    return !all.length && !active.length;
  }, '退出查找后仍有命中高亮');
  await capture('ITKA-39_D-840_03_关闭查找');
  assert.deepEqual(failures, []);
});

test(acc.case('D-2817', '长讨论快速换词后定位到新的命中文字'), async () => {
  const space = await createSpace();
  const { issue, replies } = await longDiscussion(space);
  await openIssue(space, issue);
  await page.locator(`[data-reply-anchor="${replies[0].id}"]`).waitFor({ state: 'attached' });
  assert.equal(await readingPosition(replies[10]), null, '旧词回复应从视口外开始');
  assert.equal(await readingPosition(replies[25]), null, '新词回复应从视口外开始');
  await page.keyboard.press('Control+F');
  const bar = page.locator('[data-issue-find]');
  const input = bar.getByPlaceholder('查找…');
  try {
    await input.fill('accitka39first');
    // 界面使用 Electron IPC 查找。1/1 表示旧查询已返回，旧目标已交给定位逻辑。
    await bar.locator('[aria-live="polite"]').filter({ hasText: /^1\/1$/ }).waitFor();
    await input.fill('accitka39second');
    let consecutive = 0;
    await until(async () => {
      const [hit] = await findHighlights('team-issue-find-active');
      const highlights = await findHighlights('team-issue-find');
      const onlyNewWord = highlights.length === 1 && highlights[0].text === 'accitka39second';
      const atNewWord = hit?.text === 'accitka39second' && hit.comment === replies[25].id && hit.visible;
      consecutive = onlyNewWord && atNewWord ? consecutive + 1 : 0;
      return consecutive >= 5;
    }, '旧定位结束后，新词未持续停在目标回复正文中');
  } finally {
    await capture('ITKA-39_D-2817_01_换词落点');
    await input.press('Escape');
  }
  await input.waitFor({ state: 'detached' });
  assert.deepEqual(await findHighlights('team-issue-find'), []);
  assert.deepEqual(await findHighlights('team-issue-find-active'), []);
  assert.equal(await page.locator(`[data-comment-content="${replies[25].id}"]`).count(), 0);
  await capture('ITKA-39_D-2817_02_退出恢复');
});

test(acc.case('D-2818', '长讨论退出查找后恢复目标回复的折叠预览'), async () => {
  const space = await createSpace();
  const { issue, replies } = await longDiscussion(space);
  const id = replies[25].id;
  const anchor = page.locator(`[data-reply-anchor="${id}"]`);
  const preview = anchor.locator(`[data-comment-preview="${id}"]`);
  const content = anchor.locator(`[data-comment-content="${id}"]`);
  await openIssue(space, issue);
  await anchor.waitFor({ state: 'attached' });
  await anchor.evaluate((element) => element.scrollIntoView({ block: 'start' }));
  await preview.waitFor();
  await capture('ITKA-39_D-2818_00_查找前的折叠预览');

  await page.keyboard.press('Control+F');
  const bar = page.locator('[data-issue-find]');
  const input = bar.getByPlaceholder('查找…');
  await input.fill('accitka39second');
  await until(async () => {
    const [hit] = await findHighlights('team-issue-find-active');
    return hit?.comment === id && hit.text === 'accitka39second' && hit.visible;
  }, '按 Esc 前未看到目标回复自动展开');
  assert.equal(await content.count(), 1);
  assert.equal(await preview.count(), 0);
  console.log('[D-2818] 按 Esc 前：目标回复正文已展开，命中文字可见');
  await capture('ITKA-39_D-2818_01_Esc前展开');

  const started = Date.now();
  await input.press('Escape');
  let stable = 0;
  let previous;
  try {
    await until(async () => {
      const [barCount, expanded, folded, highlights, active] = await Promise.all([
        bar.count(), content.count(), preview.count(),
        findHighlights('team-issue-find'), findHighlights('team-issue-find-active'),
      ]);
      const state = JSON.stringify({ barCount, expanded, folded, highlights: highlights.length, active: active.length });
      if (state !== previous) console.log('[D-2818] Esc 后', Date.now() - started, 'ms', state);
      previous = state;
      const restored = barCount === 0 && expanded === 0 && folded === 1 && !highlights.length && !active.length;
      stable = restored ? stable + 1 : 0;
      return stable >= 5;
    }, 'Esc 后未观察到目标回复稳定恢复折叠预览', 8_000);
    console.log('[D-2818] Esc 后连续五次检查均为折叠预览', Date.now() - started, 'ms');
  } finally {
    await capture('ITKA-39_D-2818_02_Esc后最终状态');
  }
});

test(acc.case('D-2814', '小地图提纲跳到长讨论里的嵌套回复'), async () => {
  const space = await createSpace();
  const { issue, replies } = await longDiscussion(space);
  await openIssue(space, issue);
  const target = replies[25];
  const ticks = page.locator('[data-thread-minimap] [data-tick="reply"]');
  await ticks.last().waitFor();
  await assertReplyOffscreen(target);
  await ticks.last().hover();
  const outline = page.getByRole('list', { name: '快捷跳转' });
  await press(outline.getByRole('button', { name: /acc 复测回复 25/ }));
  try {
    await page.waitForFunction((id) => {
      const card = document.querySelector(`[data-comment-id="${id}"]`);
      const rect = card?.querySelector('[data-comment-preview], [data-comment-content]')?.getBoundingClientRect();
      const view = card?.closest('[data-team-page-body]')?.getBoundingClientRect();
      const dock = document.querySelector('[data-comment-dock][data-sticky]')?.getBoundingClientRect();
      return rect && view && rect.width > 0 &&
        Math.min(rect.bottom, view.bottom, dock?.top ?? view.bottom) - Math.max(rect.top, view.top) >= Math.min(16, rect.height) &&
        rect.height > 0;
    }, target.id, { timeout: 15_000 });
  } finally {
    await capture('ITKA-39_D-2814_01_嵌套回复落点');
  }
});

test(acc.case('D-2815', '重访长讨论后保留中段回复的位置'), async () => {
  const space = await createSpace();
  const { issue, replies } = await longDiscussion(space);
  await openIssue(space, issue);
  const target = replies[14];
  const anchor = page.locator(`[data-reply-anchor="${target.id}"]`);
  await anchor.waitFor({ state: 'attached' });
  await anchor.evaluate((element) => element.scrollIntoView({ block: 'start' }));
  const before = await stableReadingPosition(target);
  await capture('ITKA-39_D-2815_01_离开前位置');
  await go(page, `#/team/${space.id}/issues`);
  await page.getByRole('button', { name: /^视图：/ }).waitFor();
  await openIssue(space, issue);
  try {
    const after = await stableReadingPosition(target);
    console.log('[D-2815] 重访前后五次采样', before, after);
    assert.ok(after.every((position) => Math.abs(position - before.at(-1)) <= 24), '重访稳定后没有回到原回复附近');
  } finally {
    console.log('[D-2815] 回复相对视口上沿的像素', before.at(-1), await readingPosition(target));
    await capture('ITKA-39_D-2815_02_重访位置');
  }
});

test(acc.case('D-2816', '长讨论中的未读提示跳到第一条新回复（C-001）'), async () => {
  const space = await createSpace({ verifyCleanup: true });
  const username = accName('tmp').replace(/-/g, '_');
  const account = await admin('admin_operator_create', { username, display_name: username, node_id: 'node_a' });
  cleanups.push(
    () => admin('admin_operator_node_data_cleanup', { name: username, scopes: ['runtime', 'sessions', 'workspaces', 'isolation'] }),
    async () => {
      await admin('admin_operator_delete', { name: username });
      const { operators } = await admin('admin_operator_list');
      assert.ok(!operators.some((operator) => operator.username === username), '临时号仍在账号列表中：' + username);
      console.log('[D-2816 / C-001] 已核对临时账号删除', username);
    },
  );
  const author = await login(username, String(account.initial_password));
  await api('POST', `/team/v1/spaces/${space.id}/members`, { body: { user_id: author.userId, role: 'member' } });
  const spaces = await api('GET', '/team/v1/spaces', { token: author.token });
  assert.deepEqual(spaces.map(({ id }) => id), [space.id], '临时号只应加入本轮隔离空间');

  const { issue, root, replies } = await longDiscussion(space);
  await openIssue(space, issue);
  const middle = replies[14];
  const anchor = page.locator(`[data-reply-anchor="${middle.id}"]`);
  await anchor.waitFor({ state: 'attached' });
  await anchor.evaluate((element) => element.scrollIntoView({ block: 'start' }));
  await until(async () => await readingPosition(middle) !== null, '中段回复未进入视口');
  await page.getByRole('button', { name: '跳到最新', exact: true }).waitFor();
  await capture('ITKA-39_C-001_01_阅读停在中段');

  const firstText = 'acc 第一条未读嵌套回复';
  const first = await api('POST', `/team/v1/issues/${issue.id}/comments`, {
    token: author.token, body: { parent_id: root.id, content: firstText },
  });
  await page.getByRole('button', { name: '跳到最新 · 1 条新评论', exact: true }).waitFor();
  await capture('ITKA-39_C-001_02_第一条未读');
  await api('POST', `/team/v1/issues/${issue.id}/comments`, {
    token: author.token, body: { parent_id: root.id, content: 'acc 第二条未读嵌套回复' },
  });
  const jump = page.getByRole('button', { name: '跳到最新 · 2 条新评论', exact: true });
  await jump.waitFor();
  assert.notEqual(await readingPosition(middle), null, '点击前阅读位置应仍在讨论中段');
  await assertReplyOffscreen(first);
  await capture('ITKA-39_C-001_03_两条新回复');
  await press(jump);
  try {
    const text = replyCard(first).getByText(firstText, { exact: true });
    await until(async () => {
      const [view, match, dock] = await Promise.all([
        body().boundingBox(), text.boundingBox({ timeout: 500 }).catch(() => null),
        page.locator('[data-comment-dock][data-sticky]').boundingBox({ timeout: 500 }).catch(() => null),
      ]);
      return view && match && match.height > 0 && match.y >= view.y &&
        match.y + match.height <= Math.min(view.y + view.height, dock?.y ?? Infinity);
    }, '跳转后没有在视口内看到第一条新回复');
  } finally {
    await capture('ITKA-39_C-001_04_首条未读落点');
  }
});

test(acc.case('D-841', '快捷跳转小地图：正文栏右缘最上面一道「概览」，接着每条讨论一道刻度、每条回复一道短刻度；悬停出提纲，点一条跳到那条讨论'), async () => {
  const space = await createSpace();
  const { issue, roots } = await issueWithThreads(space, 15);
  await openIssue(space, issue);
  const ticks = page.locator('[data-thread-minimap] [data-tick]');
  await until(async () => (await ticks.count()) === 18, `刻度数不是 18（概览 + 15 条讨论 + 2 条回复）：${await ticks.count()}`);
  assert.deepEqual(await ticks.evaluateAll((els) => els.slice(0, 5).map((e) => e.getAttribute('data-tick'))), ['overview', 'thread', 'reply', 'reply', 'thread']);

  await ticks.last().hover();
  const outline = page.getByRole('list', { name: '快捷跳转' });
  await outline.waitFor();
  await press(outline.getByRole('button', { name: 'acc 讨论 15', exact: true }));
  const last = page.locator(`[data-thread="${roots[14].id}"]`);
  await until(async () => {
    const [b, t] = await Promise.all([body().boundingBox(), last.boundingBox()]);
    return b && t && t.y >= b.y - 1 && t.y < b.y + b.height;
  }, '点提纲最后一条没有跳到那条讨论');
  await until(async () => (await ticks.last().getAttribute('data-in-view')) !== null, '跳过去后最后一道刻度没变成「在屏幕上」');
});

test(acc.case('D-842', '离开任务再回来：正文栏滚回上次的位置'), async () => {
  const space = await createSpace();
  const { issue } = await issueWithThreads(space, 15);
  await openIssue(space, issue);
  await page.locator('[data-thread]').last().waitFor();
  const max = await body().evaluate((el) => el.scrollHeight - el.clientHeight);
  assert.ok(max > 300, `正文栏不够长，滚不动（最多 ${max}px）`);
  const target = Math.round(max / 2);
  await scrollTo(body(), target);
  await go(page, `#/team/${space.id}/issues`);
  await page.getByRole('button', { name: /^视图：/ }).waitFor();
  await openIssue(space, issue);
  await until(async () => Math.abs((await scrollTop(body())) - target) <= 2, `回到任务后没滚回 ${target}px：${await scrollTop(body())}`);
});

test(acc.case('D-843', '任务列表进任务详情再返回：列表停在原来的位置'), async () => {
  const space = await createSpace();
  const issues = [];
  for (let i = 0; i < 40; i += 1) issues.push(await createIssue(space, { status: 'todo' }));
  await go(page, `#/team/${space.id}/issues`);
  await chooseMode('列表');
  const list = page.getByTestId('issues-body');
  await page.locator(`[data-issue-id="${issues[0].id}"]`).waitFor();
  const max = await list.evaluate((el) => el.scrollHeight - el.clientHeight);
  assert.ok(max > 300, `列表不够长，滚不动（最多 ${max}px）`);
  const target = Math.round(max / 2);
  await scrollTo(list, target);
  const row = await until(
    () => list.evaluate((el) => {
      const box = el.getBoundingClientRect();
      return [...el.querySelectorAll('[data-issue-id]')].find((r) => r.getBoundingClientRect().top > box.top + 40)?.getAttribute('data-issue-id');
    }),
    '列表里找不到一行可点',
  );
  await press(page.locator(`[data-issue-id="${row}"] button`).first());
  await page.getByRole('textbox', { name: '标题', exact: true }).waitFor();
  await page.goBack();
  await list.waitFor();
  await until(async () => Math.abs((await scrollTop(list)) - target) <= 2, `返回列表后没停在 ${target}px：${await scrollTop(list)}`);
});

test(acc.case('D-844', '任务详情右栏左缘可拖宽，换个任务也是这个宽度；双击拖柄回到默认'), async () => {
  await keepLocal('team.issueAsideWidth');
  const space = await createSpace();
  const a = await createIssue(space);
  const b = await createIssue(space);
  await page.evaluate(() => localStorage.removeItem('team.issueAsideWidth'));
  await openIssue(space, a);
  const handle = page.getByTestId('aside-resize');
  await handle.waitFor();
  const aside = handle.locator('xpath=following-sibling::aside');
  const width = async () => Math.round((await aside.boundingBox()).width);
  const start = await width();
  const h = await handle.boundingBox();
  await page.mouse.move(h.x + h.width / 2, h.y + h.height / 2);
  await page.mouse.down();
  for (let dx = 10; dx <= 60; dx += 10) await page.mouse.move(h.x + h.width / 2 - dx, h.y + h.height / 2);
  await page.mouse.up();
  const dragged = await width();
  assert.ok(dragged > start + 30, `往左拖 60px 后右栏没变宽：${start} → ${dragged}`);
  await openIssue(space, b);
  await page.getByTestId('aside-resize').waitFor();
  assert.ok(Math.abs((await width()) - dragged) <= 1, `换个任务右栏宽度没记住：${dragged} → ${await width()}`);
  await page.getByTestId('aside-resize').dblclick();
  await until(async () => Math.abs((await width()) - start) <= 1, `双击拖柄没回到默认 ${start}px：${await width()}`);
});
