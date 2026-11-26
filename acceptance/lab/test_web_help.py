"""Real Obscura navigation through the candidate's web help."""

import json
import re
import time

import pytest
from websockets.sync.client import connect

from lab import CP_URL


@pytest.mark.case("U-09")
def test_help_home_opens_quickstart(me, workspace):
    script = r"""
const assert = require('node:assert/strict');
const { launch } = require('/usr/local/bin/beatrice-node-browser');
(async () => {
  const browser = await launch();
  try {
    const page = await browser.newPage();
    await page.goto(__HELP_URL__, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.getByRole('navigation', { name: 'Main Navigation' })
      .getByRole('link', { name: '快速上手', exact: true }).click({ timeout: 10000 });
    await page.waitForURL('**/help/guide/quickstart.html', { timeout: 10000 });
    const heading = page.getByRole('heading', { name: '五分钟上手', level: 1 });
    await heading.waitFor({ state: 'visible', timeout: 10000 });
    assert.match(new URL(page.url()).pathname, /^\/help\/guide\/quickstart\.html$/);
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
"""
    script = script.replace("__HELP_URL__", json.dumps(f"{CP_URL}/help/"))
    me.must("fs_write", {"workspace": workspace, "path": "acc-web-help.cjs", "content": script})
    url = me.ws_url(f"/term?workspace={workspace}")
    with connect(url, additional_headers={"Authorization": f"Bearer {me.token}"}) as sock:
        sock.recv(timeout=10)
        sock.send("node acc-web-help.cjs; printf '\\nBEATRICE_WEB_%s_END\\n' \"$?\"\n")
        output = ""
        deadline = time.monotonic() + 75
        while not (result := re.search(r"BEATRICE_WEB_(\d+)_END", output)):
            remaining = deadline - time.monotonic()
            assert remaining > 0, output[-3000:]
            try:
                frame = sock.recv(timeout=remaining)
            except TimeoutError as exc:
                raise AssertionError(f"浏览器测试未完成：{output[-3000:]}") from exc
            output += frame.decode("utf-8", "replace") if isinstance(frame, bytes) else frame
        assert result[1] == "0", output[-3000:]
