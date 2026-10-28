// Team · 体验对齐 Multica 第五轮 · 项目描述的附件和 @ 候选（桌面）：D-1572 ~ D-1575。
// D-1572 粘贴图片就地显示并随描述存下；D-1573 拖进文件成文件卡片；D-1574 描述里 @ 选任务；D-1575 打任务编号变提及。
// 粘贴 / 拖放用页面里构造的 ClipboardEvent / DragEvent（带 DataTransfer 里的 File）派发，和系统剪贴板、真拖动走同一段处理。
import assert from 'node:assert/strict';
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

async function until(pred, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await pred();
    if (last) return last;
    await page.waitForTimeout(250);
  }
  assert.fail(label);
}

const projectEditor = () => page.getByRole('textbox', { name: '写点项目背景、目标、约定……', exact: true });
const getProject = (project) => api('GET', `/team/v1/projects/${project.id}`);

async function openProject(space, project) {
  await go(page, `#/team/${space.id}/projects/${project.id}`);
  await projectEditor().waitFor();
}

// 1×1 PNG
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

/** 往 locator 粘贴一张图片（页面里构造 ClipboardEvent） */
const pasteImage = (locator, name) =>
  locator.evaluate(
    (el, { name, base64 }) => {
      const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], name, { type: 'image/png' }));
      el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
    },
    { name, base64: PNG_BASE64 },
  );

/** 点进项目描述，光标放到末尾 */
async function focusDescription() {
  await projectEditor().click();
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

test(acc.case('D-1572', '项目描述里粘贴图片：当场在光标处显示，停笔后服务端项目描述有图片引用；切走再回来图片还在'), async () => {
  const space = await createSpace();
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj'), description: '看图' } });
  await openProject(space, project);
  await focusDescription();
  await pasteImage(projectEditor(), 'acc-proj.png');
  await projectEditor().locator('img').first().waitFor();
  await until(async () => /!\[acc-proj\.png\]\(attachment:\/\/[^)]+\)/.test((await getProject(project)).description ?? ''), '服务端项目描述里没有图片引用', 8_000);
  await go(page, `#/team/${space.id}/issues`);
  await openProject(space, project);
  await projectEditor().locator('img').first().waitFor();
});

test(acc.case('D-1573', '项目描述里拖进非图片文件成文件卡片：卡片在正文里，服务端有文件引用，点开是应用内预览'), async () => {
  const space = await createSpace();
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj'), description: '看文件' } });
  await openProject(space, project);
  await focusDescription();
  await projectEditor().evaluate((el) => {
    const dt = new DataTransfer();
    dt.items.add(new File(['acc 项目文件内容'], 'acc-proj-note.txt', { type: 'text/plain' }));
    el.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
  });
  const card = projectEditor().locator('[data-file-card]').filter({ hasText: 'acc-proj-note.txt' });
  await card.waitFor();
  await until(async () => /\n\n\[acc-proj-note\.txt\]\(attachment:\/\/[^)]+\)/.test((await getProject(project)).description ?? ''), '服务端项目描述里没有文件链接一段', 8_000);
  await press(card);
  await page.getByText('acc 项目文件内容').first().waitFor();
});

test(acc.case('D-1574', '项目描述里打 @：弹出提及候选（在编辑器下方），选一个任务 → 变成提及标签，存成 mention://issue/…'), async () => {
  const space = await createSpace();
  const other = await createIssue(space, {});
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj'), description: '见' } });
  await openProject(space, project);
  await focusDescription();
  await page.keyboard.type(` @${other.title.slice(0, 12)}`);
  const list = page.getByRole('listbox', { name: '提及', exact: true });
  await list.waitFor();
  await press(list.getByRole('option').first());
  await until(async () => ((await getProject(project)).description ?? '').includes(`mention://issue/${other.id}`), '服务端项目描述里没有任务提及', 6_000);
});

test(acc.case('D-1575', '项目描述里打完任务编号再敲空格：自动变成任务提及标签，存成 mention://issue/…'), async () => {
  const space = await createSpace();
  const other = await createIssue(space, {});
  const project = await api('POST', `/team/v1/spaces/${space.id}/projects`, { body: { title: accName('proj'), description: '依赖' } });
  await openProject(space, project);
  await focusDescription();
  await page.keyboard.type(` ${other.identifier} `);
  await until(async () => ((await getProject(project)).description ?? '').includes(`mention://issue/${other.id}`), '编号没有变成任务提及', 6_000);
  assert.ok((await projectEditor().innerText()).includes(other.identifier), '编辑器里看不到任务编号');
});
