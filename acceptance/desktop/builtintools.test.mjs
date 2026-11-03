// D-1972：只经设置界面验证五项开关的保存，并恢复原值与自定义状态。
import assert from 'node:assert/strict';
import { acc, after, app, detach, go, press, test } from './desktop.mjs';

after(detach);
const TOOLS = '#/settings?tab=builtin-tools';
const names = ['浏览器', '文档工坊', '协同模式', '本机命令执行', 'SSH 远程命令'];
const label = (name) => `切换 ${name} 工具`;
const toggle = (page, name) => page.getByRole('switch', { name: label(name), exact: true });
const reset = (page, name) => toggle(page, name).locator('..').getByRole('button', { name: '恢复默认', exact: true });

async function setChecked(page, name, checked) {
  const control = toggle(page, name);
  if ((await control.getAttribute('aria-checked')) !== String(checked)) await press(control);
  await page.waitForFunction(({ ariaLabel, value }) => {
    const el = [...document.querySelectorAll('[role="switch"]')].find((e) => e.getAttribute('aria-label') === ariaLabel);
    return el && !el.disabled && el.getAttribute('aria-checked') === value;
  }, { ariaLabel: label(name), value: String(checked) });
}

test(acc.case('D-1972', '工具页五项开关保存，浏览器与自动操作页共用默认值'), async () => {
  const { page } = await app();
  await go(page, TOOLS);
  await toggle(page, 'SSH 远程命令').waitFor();
  // 五项本机内置工具 + 跟账号走的「团队空间」（D-1800 覆盖）
  assert.equal(await page.locator('#settings-panel-builtin-tools').getByRole('switch').count(), 6);
  await page.getByRole('switch', { name: label('团队空间'), exact: true }).waitFor();
  const original = [];
  for (const name of names) original.push({
    name,
    checked: (await toggle(page, name).getAttribute('aria-checked')) === 'true',
    customized: (await reset(page, name).count()) > 0,
  });
  try {
    for (const checked of [false, true]) {
      for (const name of names) await setChecked(page, name, checked);
      await go(page, '#/settings?tab=computer-use');
      const browser = page.locator('#automation-browser').getByRole('switch');
      await browser.waitFor();
      assert.equal(await browser.getAttribute('aria-checked'), String(checked));
      await go(page, TOOLS);
      for (const name of names) {
        await toggle(page, name).waitFor();
        assert.equal(await toggle(page, name).getAttribute('aria-checked'), String(checked), `${name} 未保存`);
      }
    }
  } finally {
    await go(page, TOOLS);
    for (const { name, checked, customized } of original) {
      await setChecked(page, name, checked);
      if (!customized && await reset(page, name).count()) {
        await press(reset(page, name));
        await reset(page, name).waitFor({ state: 'detached' });
      }
      assert.equal(await toggle(page, name).getAttribute('aria-checked'), String(checked), `${name} 原值未恢复`);
      assert.equal((await reset(page, name).count()) > 0, customized, `${name} 自定义状态未恢复`);
    }
  }
});
