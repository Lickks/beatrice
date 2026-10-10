// 新建任务页的任务建议：D-65 悬停预览、点击填入不发送、换一批、不再显示。
import assert from 'node:assert/strict';
import { acc, after, app, before, closeMenus, go, detach, test } from './desktop.mjs';

const HIDDEN_KEY = 'cindy.homeSuggestions.hidden';
const DRAFT = '#/cc-agent/new';

let page;
let hiddenBefore;
before(async () => {
  ({ page } = await app());
  // 「不再显示」记在本机：开跑前记下原值，收尾按原值放回。
  hiddenBefore = await page.evaluate((k) => localStorage.getItem(k), HIDDEN_KEY);
});
after(async () => {
  try {
    if (page) {
      await page.evaluate(([k, v]) => {
        if (v === null) localStorage.removeItem(k);
        else localStorage.setItem(k, v);
      }, [HIDDEN_KEY, hiddenBefore]);
      await clearComposer();
    }
  } finally {
    await detach();
  }
});

const main = () => page.getByTestId('create-agent-main');
const editor = () => main().locator('.ProseMirror');
const rows = () => main().getByTestId(/^home-suggestion-[A-Za-z]+$/);
const preview = () => main().getByTestId('chat-input-prompt-preview');

async function clearComposer() {
  await go(page, DRAFT);
  await editor().click();
  await page.keyboard.press('Control+A');
  await page.keyboard.press('Delete');
}

async function rowInfo() {
  return rows().evaluateAll((els) => els.map((el) => ({
    id: el.getAttribute('data-testid'),
    prompt: document.getElementById(el.getAttribute('aria-describedby'))?.textContent ?? '',
  })));
}

test(acc.case('D-65', '新建任务页的任务建议：悬停预览、点击填入不发送、换一批、不再显示'), async () => {
  await closeMenus(page);
  await page.evaluate((k) => localStorage.removeItem(k), HIDDEN_KEY);
  // 建议列表在挂载时读「不再显示」，先离开再回来让它按清掉后的状态重新出现。
  await go(page, '#/settings?tab=general');
  await clearComposer();
  await rows().first().waitFor();

  const first = await rowInfo();
  assert.ok(first.length >= 2, `建议行太少：${first.length}`);
  assert.ok(first.every((r) => r.prompt.trim()), '有建议行没有对应的提示词');

  // 悬停只预览，不改输入框。
  await rows().first().hover();
  await preview().waitFor();
  assert.equal((await preview().innerText()).trim(), first[0].prompt.trim(), '预览的不是这一行的提示词');
  assert.equal((await editor().innerText()).trim(), '', '悬停就改了输入框里的内容');
  await page.mouse.move(5, 5);
  await preview().waitFor({ state: 'detached' });

  // 点击填入，不发送、不建会话。
  await rows().first().click();
  await page.waitForTimeout(1500);
  assert.equal((await editor().innerText()).trim(), first[0].prompt.trim(), '点了建议，提示词没填进输入框');
  assert.equal(await page.evaluate(() => location.hash), DRAFT, '点了建议就离开了新建页（像是直接发送了）');
  await clearComposer();

  // 换一批。
  await main().getByTestId('home-suggestions-shuffle').click();
  const second = await rowInfo();
  assert.equal(second.length, first.length, '换一批后行数变了');
  assert.ok(second.every((r) => !first.some((f) => f.id === r.id)), '换一批后还是原来那几条');

  // 不再显示：离开再回来也不出现。
  await main().getByTestId('home-suggestions-dismiss').click();
  await main().getByTestId('home-suggestions').waitFor({ state: 'detached' });
  await go(page, '#/settings?tab=general');
  await go(page, DRAFT);
  await editor().waitFor();
  await page.waitForTimeout(1000);
  assert.equal(await rows().count(), 0, '点了「不再显示」，回到新建页建议又出现了');
});
