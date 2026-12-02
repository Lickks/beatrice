const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const { join } = require("node:path");
const { launch } = require("/usr/local/bin/beatrice-node-browser");

const cp = process.env.ACC_CP_URL;
const admin = process.env.ACC_ADMIN_TOKEN;
const target = "node_b";
const testAccounts = [];
let batchId;
assert.ok(cp && admin, "browser test needs a candidate control plane and its admin token");

async function request(url, path, body, token) {
  const response = await fetch(new URL(path, url), {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  const payload = await response.json();
  assert.ok(response.ok && !payload.error, `${body.method ?? path}: ${response.status} ${JSON.stringify(payload.error ?? payload.detail)}`);
  return payload.result ?? payload;
}

const rpc = (url, token, method, params = {}) => request(url, "/rpc", { method, params }, token);
const cpRpc = (method, params) => rpc(cp, admin, method, params);

async function createAccount(nodeId) {
  const username = "acc_batch_" + randomBytes(4).toString("hex");
  const created = await cpRpc("admin_operator_create", { username, display_name: username, node_id: nodeId });
  const entry = { id: created.operator.id, username, password: created.initial_password };
  testAccounts.push(entry);
  return entry;
}
const login = (account) => request(cp, "/auth/login", { username: account.username, password: account.password });

async function findBatch() {
  if (testAccounts.length !== 3) return null;
  const { batches } = await cpRpc("admin_operator_migration_batch_list");
  for (const entry of batches.filter((entry) => entry.target_node_id === target && entry.count === 3)) {
    const { batch } = await cpRpc("admin_operator_migration_batch_status", { batch_id: entry.id });
    if (testAccounts.every(({ id }) => batch.items.some((item) => item.user_id === id))) return batch;
  }
  return null;
}

async function waitForBatch() {
  const deadline = Date.now() + 240000;
  while (Date.now() < deadline) {
    const { batch } = await cpRpc("admin_operator_migration_batch_status", { batch_id: batchId });
    if (batch.state === "finished") return batch;
    await delay(1000);
  }
  throw new Error("batch did not finish; temporary account cleanup deferred");
}

async function assertReadableDialog(page, dialog) {
  assert.equal(await page.locator("main > .page-body").isVisible(), false);
  const columns = await dialog.getByRole("columnheader").evaluateAll((cells) =>
    cells.map((cell) => {
      const { left, width } = cell.getBoundingClientRect();
      return { left, width };
    }),
  );
  assert.equal(columns.length, 3);
  assert.ok(columns.every(({ left, width }, i) =>
    width >= 80 && (i === 0 || left >= columns[i - 1].left + columns[i - 1].width - 1),
  ), "account, node and result must occupy separate readable columns");
}

async function run() {
  const nodes = (await cpRpc("admin_node_list")).nodes;
  const destination = nodes.find((node) => node.id === target);
  assert.ok(destination && nodes.some((node) => node.id === "node_a"), "two task nodes are required");
  const first = await createAccount("node_a");
  const second = await createAccount("node_a");
  const alreadyThere = await createAccount(target);
  const workspace = "acc-bulk-migration";
  for (const account of [first, second]) {
    const { node, node_token: token } = await login(account);
    await rpc(node.url, token, "workspace_create", { name: workspace });
    await rpc(node.url, token, "fs_write", { workspace, path: "check.txt", content: account.username });
  }

  const browser = await launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
    const save = async (name) => {
      if (process.env.ACC_EVIDENCE_DIR) await page.screenshot({ path: join(process.env.ACC_EVIDENCE_DIR, name + ".png") });
    };
    await page.goto(new URL("/admin/", cp).href, { waitUntil: "domcontentloaded" });
    await page.evaluate((token) => sessionStorage.setItem("awb_admin_token", token), admin);
    await page.goto(new URL("/admin/operators", cp).href, { waitUntil: "domcontentloaded" });
    for (const account of [first, second, alreadyThere]) {
      const checkbox = page.locator(`[aria-label="选择 ${account.username}"]`);
      await checkbox.waitFor({ state: "attached", timeout: 15000 });
      await checkbox.evaluate((element) => element.closest("td").click());
    }
    await page.getByRole("button", { name: "批量迁移…", exact: true }).click();
    let dialog = page.getByRole("dialog");
    await dialog.locator("select").selectOption(target);
    const confirm = dialog.getByRole("button", { name: "开始迁移 2 个账号", exact: true });
    await confirm.waitFor({ timeout: 35000 });
    await dialog.getByText("跳过 · 目标节点与当前节点相同").waitFor();
    assert.equal(await confirm.isEnabled(), true);
    await assertReadableDialog(page, dialog);
    await save("C-27-confirm");
    await confirm.click();
    await dialog.getByText("批量迁移进度", { exact: true }).waitFor();
    batchId = (await findBatch())?.id;
    assert.ok(batchId, "submitted batch is queryable by its exact test accounts");

    // Drop all page state and recover the batch from its persisted list.
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "批量迁移进度", exact: true }).click();
    dialog = page.getByRole("dialog");
    await dialog.locator(`[data-batch-id="${batchId}"]`)
      .getByRole("button", { name: "查看进度" }).click({ timeout: 15000 });
    await dialog.getByRole("row").filter({ hasText: first.username }).waitFor();
    const settled = await waitForBatch();
    const items = testAccounts.map(({ id }) => settled.items.find((item) => item.user_id === id));
    assert.deepEqual(items.map((item) => item.state), ["succeeded", "succeeded", "skipped"]);
    assert.equal(items[2].migration, null);
    assert.equal((await cpRpc("admin_operator_migration_status", { user_id: alreadyThere.id })).migration, null);
    await dialog.getByRole("button", { name: "刷新", exact: true }).click();
    await dialog.getByRole("row").filter({ hasText: first.username }).getByText(/^已完成/).waitFor();
    await dialog.getByRole("row").filter({ hasText: second.username }).getByText(/^已完成/).waitFor();
    const skippedStatus = dialog.getByRole("row").filter({ hasText: alreadyThere.username })
      .getByRole("cell", { name: /^跳过/ });
    await skippedStatus.waitFor();
    assert.match(await skippedStatus.innerText(), /目标节点与当前节点相同/);
    await assertReadableDialog(page, dialog);
    await save("C-27-progress");
    for (const account of [first, second]) {
      const { node, node_token: token } = await login(account);
      assert.equal(node.id, target);
      const file = await rpc(node.url, token, "fs_read", { workspace, path: "check.txt" });
      assert.equal(file.content ?? file.text, account.username);
    }
    console.log("C-27: preview, persisted batch, two real transfers, and the skipped account passed");
  } finally {
    await browser.close();
  }
}

async function cleanup() {
  batchId ||= (await findBatch())?.id;
  const batch = batchId ? await waitForBatch() : null;
  const failures = [];
  for (const account of testAccounts) {
    const job = batch?.items.find((item) => item.user_id === account.id)?.migration;
    try {
      if (job?.state === "succeeded") {
        await cpRpc("admin_operator_migrate_cleanup_source", { migration_id: job.id });
      } else if (job?.state === "failed" && !job.flipped) {
        await cpRpc("admin_operator_migrate_discard", { migration_id: job.id });
      }
    } catch (error) {
      failures.push(error);
    }
    try {
      await cpRpc("admin_operator_delete", { user_id: account.id });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length) throw new AggregateError(failures, "temporary account cleanup failed");
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  try {
    await cleanup();
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
});
