// 回形针加的文件也挂成下方的附件卡片、不进正文，描述里有光标时也一样）；D-631 评论附件删除；D-632 任务本身的表情。
// D-634 描述冲突对比、保留我的版本；D-635 标题冲突对比、使用最新版本。
// 团队空间、任务、评论、附件经控制面对外接口准备，收尾删掉团队空间。
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { acc, accName, after, app, before, CP_URL, detach, go, PASSWORD, press, test, USER } from './desktop.mjs';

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

async function createSpace() {
  const name = accName('team');
  const space = await api('POST', '/team/v1/spaces', { body: { name, slug: name } });
  cleanups.push(() => api('DELETE', `/team/v1/spaces/${space.id}`));
  return space;
}

const createIssue = (space, body) => api('POST', `/team/v1/spaces/${space.id}/issues`, { body: { title: accName('issue'), ...body } });
const getIssue = (issue) => api('GET', `/team/v1/issues/${issue.id}`);

async function uploadBlob(space, name, type = 'text/plain', bytes = Buffer.from(name)) {
  const res = await fetch(`${CP_URL}/team/v1/spaces/${space.id}/blobs`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${me.token}`, 'X-Filename': name, 'Content-Type': type },
    body: bytes,
  });
  const json = await res.json();
  if (!res.ok || json.error) throw new Error(`上传 ${name} 失败: ${res.status} ${JSON.stringify(json).slice(0, 300)}`);
  return json.result.id;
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

const descEditor = () => page.getByRole('textbox', { name: '添加描述（支持 Markdown）…', exact: true });
const bar = () => page.locator('[data-issue-reactions]');
const confirmDelete = () => press(page.getByRole('alertdialog').getByRole('button', { name: '删除', exact: true }));

/** 描述是常驻编辑器：点进去，光标放到末尾 */
async function editDescription() {
  await descEditor().waitFor();
  await descEditor().click();
  await page.keyboard.press('Control+End');
}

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

test(acc.case('D-631', '评论附件：图片和文件分行且保持顺序，仍可删除附件'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, {});
  const png = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 320;
    canvas.height = 200;
    const context = canvas.getContext('2d');
    context.fillStyle = 'navy';
    context.fillRect(0, 0, 320, 200);
    return canvas.toDataURL('image/png').split(',')[1];
  });
  const image = await uploadBlob(space, 'acc-shot.png', 'image/png', Buffer.from(png, 'base64'));
  const longName = 'acc-attachment-with-a-deliberately-long-filename.txt';
  const file = await uploadBlob(space, longName);
  const second = await uploadBlob(space, 'acc-readable-notes.txt');
  const path = `/team/v1/issues/${issue.id}/comments`;
  const comment = await api('POST', path, {
    body: { content: '/note acc mixed attachments', attachment_ids: [image, file, second] },
  });
  const reply = await api('POST', path, {
    body: { content: '/note acc mixed reply', parent_id: comment.id, attachment_ids: [file, image, second] },
  });
  const cards = (entry) => page.locator(`[data-comment-id="${entry.id}"] [data-attachment-id]`);
  const prefsKey = 'beatrice.team.commentComposer.v1';
  const originalPrefs = await page.evaluate((key) => localStorage.getItem(key), prefsKey);
  async function checkRows(entry, order, variant, narrow = false) {
    const nodes = cards(entry);
    await nodes.nth(2).waitFor();
    const thumbnail = page.locator(`[data-comment-id="${entry.id}"] [data-image-variant="${variant}"]`);
    await thumbnail.scrollIntoViewIfNeeded();
    await thumbnail.and(page.locator('[data-thumb="ready"]')).waitFor();
    assert.deepEqual(await nodes.evaluateAll((els) => els.map((el) => el.querySelector('button').title)), order);
    const bounds = await nodes.evaluateAll((els, narrow) => {
      const list = els[0].parentElement;
      const width = list.style.width;
      if (narrow) list.style.width = 'min(240px, 100%)';
      try {
        const { left, right } = list.getBoundingClientRect();
        return els.map((el) => {
          const rect = el.getBoundingClientRect();
          return { top: rect.top, bottom: rect.bottom, fits: rect.left >= left - 1 && rect.right <= right + 1 };
        });
      } finally {
        list.style.width = width;
      }
    }, narrow);
    assert.ok(bounds.every((rect) => rect.fits), '附件不能溢出评论栏');
    for (let index = 1; index < order.length; index += 1) {
      if (order[index].endsWith('.png') !== order[index - 1].endsWith('.png')) {
        assert.ok(bounds[index].top > bounds[index - 1].bottom, '不同类型的附件必须换行');
      }
    }
  }
  try {
    for (const layout of ['thumbnails', 'full']) {
      await page.evaluate(([key, imageLayout]) => {
        const current = JSON.parse(localStorage.getItem(key) || '{}');
        localStorage.setItem(key, JSON.stringify({ ...current, imageLayout }));
      }, [prefsKey, layout]);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await openIssue(space, issue);
      const variant = layout === 'full' ? 'full' : 'thumbnail';
      await checkRows(comment, ['acc-shot.png', longName, 'acc-readable-notes.txt'], variant);
      await checkRows(reply, [longName, 'acc-shot.png', 'acc-readable-notes.txt'], variant);
      if (variant === 'thumbnail') {
        await checkRows(comment, ['acc-shot.png', longName, 'acc-readable-notes.txt'], variant, true);
      }
      if (process.env.ACC_REPORT_PATH) {
        const thread = page.locator(`[data-thread="${comment.id}"]`);
        await thread.screenshot({ path: join(dirname(process.env.ACC_REPORT_PATH), `D-631-${variant}.png`) });
      }
    }

    const inComment = page.locator(`[data-comment-id="${comment.id}"]`);
    await press(inComment.getByRole('button', { name: 'acc-shot.png', exact: true }));
    const preview = page.locator('[data-preview-position]');
    await preview.waitFor();
    await press(page.getByRole('button', { name: '下一个', exact: true }));
    await page.locator('[data-preview-text]').getByText(longName, { exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await preview.waitFor({ state: 'detached' });
    await inComment.locator('[data-attachment-id]').filter({ hasText: longName })
      .getByRole('button', { name: '下载', exact: true }).waitFor();
    await press(inComment.getByRole('button', { name: `删除附件 ${longName}`, exact: true }));
    await confirmDelete();
    await inComment.getByRole('button', { name: `删除附件 ${longName}`, exact: true }).waitFor({ state: 'detached' });
    const comments = await api('GET', path);
    assert.deepEqual(comments.find((item) => item.id === comment.id).attachments.map((a) => a.blob_id), [image, second]);
    assert.equal(await cards(reply).count(), 3, '删除根评论附件不应改动回复');
  } finally {
    await page.evaluate(([key, stored]) => {
      if (stored === null) localStorage.removeItem(key);
      else localStorage.setItem(key, stored);
    }, [prefsKey, originalPrefs]);
    await page.reload({ waitUntil: 'domcontentloaded' });
  }
});

test(acc.case('D-632', '任务本身的表情：描述下方加 👍 显示「👍 1」并高亮，再点一次取消'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: 'acc 描述' });
  await openIssue(space, issue);
  await press(bar().getByRole('button', { name: '给任务加表情', exact: true }));
  await press(page.getByRole('button', { name: '👍', exact: true }));
  const chip = bar().locator('button[aria-pressed="true"]').filter({ hasText: '👍' });
  await chip.waitFor();
  assert.equal((await chip.innerText()).replace(/\s/g, ''), '👍1');
  await until(async () => (await getIssue(issue)).reactions.some((r) => r.emoji === '👍' && r.actor_id === me.userId), '服务端任务上没有这个表情');
  await press(chip);
  await chip.waitFor({ state: 'detached' });
  await until(async () => (await getIssue(issue)).reactions.length === 0, '取消后服务端还留着表情');
});

test(acc.case('D-634', '描述冲突：改描述期间别人也改了 → 出对比、我的内容还在；点「保留我的版本」→ 存成我的'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { description: 'acc 起点' });
  await openIssue(space, issue);
  await editDescription();
  const fresh = await getIssue(issue);
  await api('PATCH', `/team/v1/issues/${issue.id}`, { body: { description: 'acc 别人改的', expected_revision: fresh.revision } });
  await page.keyboard.type(' 我的');
  const compare = page.locator('[data-revision-conflict="description"]');
  await compare.waitFor({ timeout: 8_000 });
  const text = await compare.innerText();
  for (const want of ['服务端最新版本', '你的本地版本', 'acc 别人改的', '我的']) assert.ok(text.includes(want), `对比里没有「${want}」：${text}`);
  assert.ok((await descEditor().innerText()).includes('我的'), '冲突后编辑器里我的内容没了');
  assert.equal((await getIssue(issue)).description, 'acc 别人改的', '冲突时把别人的描述覆盖了');

  await press(compare.getByRole('button', { name: '保留我的版本', exact: true }));
  await compare.waitFor({ state: 'detached' });
  await until(async () => (await getIssue(issue)).description.includes('我的'), '保留我的版本后服务端不是我的版本');
});

test(acc.case('D-635', '标题冲突：改标题期间别人也改了 → 失焦出对比、输入框留着我的；点「使用最新版本」→ 换成别人的、不覆盖'), async () => {
  const space = await createSpace();
  const issue = await createIssue(space, { title: 'acc-起点标题' });
  await openIssue(space, issue);
  const title = page.getByRole('textbox', { name: '标题', exact: true });
  await title.click();
  await title.press('End');
  await page.keyboard.type(' 我的');
  const fresh = await getIssue(issue);
  await api('PATCH', `/team/v1/issues/${issue.id}`, { body: { title: 'acc-别人改的标题', expected_revision: fresh.revision } });
  await page.waitForTimeout(1_000); // 等实时推送到达：改着的标题不该被它覆盖
  assert.equal(await title.inputValue(), 'acc-起点标题 我的', '改着的标题被推来的新标题覆盖了');
  await title.press('Enter');
  const compare = page.locator('[data-revision-conflict="title"]');
  await compare.waitFor();
  assert.equal(await title.inputValue(), 'acc-起点标题 我的', '冲突后输入框里不是我的版本');
  assert.equal((await getIssue(issue)).title, 'acc-别人改的标题', '冲突时把别人的标题覆盖了');

  await press(compare.getByRole('button', { name: '使用最新版本', exact: true }));
  await compare.waitFor({ state: 'detached' });
  assert.equal(await title.inputValue(), 'acc-别人改的标题');
  assert.equal((await getIssue(issue)).title, 'acc-别人改的标题');
});
