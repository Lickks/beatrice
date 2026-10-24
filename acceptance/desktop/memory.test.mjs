// 记忆：D-105 升级前存在本机的 AWB 项目记忆，开会话时并进 Server。
// 在 dev 实例的 userData 里种一份「旧版」的本机分区、删掉迁移标记，开一个会话后经 Server
// 接口核对；收尾删掉 Server 上那一条和本机备份。
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  USER, USER_DATA, acc, after, app, before, deleteSession, detach, ensureFixtureProject, newSession, node, test,
  waitSessionIdle,
} from './desktop.mjs';

let page;
let n;
let WS;
const created = [];
// 产品模式下登录账号在本机的数据根：owners/<sha256("awb:<用户名>") 前 20 位>
const OWNER_ROOT = path.join(USER_DATA, 'owners', createHash('sha256').update(`awb:${USER}`).digest('hex').slice(0, 20));
const MARKER = path.join(OWNER_ROOT, '.maker-memory-server-v1.json');
const DIR_NAME = `acc-mem-${randomBytes(4).toString('hex')}`;
const LOCAL_DIR = path.join(OWNER_ROOT, 'maker-memory', DIR_NAME);
const BACKUP_DIR = path.join(OWNER_ROOT, 'maker-memory-migrated', DIR_NAME);
const FILENAME = `feedback_${DIR_NAME}.md`;
const SENTINEL = `ACC-D105-${randomBytes(4).toString('hex').toUpperCase()}`;
let scope;

before(async () => {
  ({ page } = await app());
  n = await node();
  WS = await ensureFixtureProject(page);
  scope = `ssh:awb:awb://${WS}`;
});

after(async () => {
  try {
    for (const id of created) await deleteSession(page, id).catch(() => {});
    await n.rpc('memory', { op: 'delete', scope, filename: FILENAME });
    rmSync(LOCAL_DIR, { recursive: true, force: true });
    rmSync(BACKUP_DIR, { recursive: true, force: true });
  } finally {
    await detach();
  }
});

async function serverFiles() {
  const r = await n.rpc('memory', { op: 'export' });
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 300));
  const partition = (r.body.result?.partitions ?? []).find((p) => p.scope === scope);
  return (partition?.records ?? []).filter((rec) => rec.body.includes(SENTINEL)).map((rec) => rec.filename);
}

test(acc.case('D-105', '升级前存在本机的 AWB 项目记忆，开会话时并进 Server，本机挪进备份，不重复上传'), async () => {
  assert.ok(existsSync(OWNER_ROOT), `找不到 ${USER} 的本机数据目录：${OWNER_ROOT}`);
  mkdirSync(LOCAL_DIR, { recursive: true });
  writeFileSync(path.join(LOCAL_DIR, 'meta.json'), JSON.stringify({ absPath: scope, createdAt: '2026-01-01T00:00:00.000Z', lastUsedAt: '2026-01-01T00:00:00.000Z' }));
  writeFileSync(
    path.join(LOCAL_DIR, FILENAME),
    `---\ntitle: acc 旧记忆\ndescription: ${SENTINEL}\ntype: feedback\nupdatedAt: '2026-01-01T00:00:00.000Z'\n---\nThe code word is ${SENTINEL}.\n`,
  );
  rmSync(MARKER, { force: true });

  const first = await newSession(page, WS);
  created.push(first);
  await waitSessionIdle(page, first);
  assert.deepEqual(await serverFiles(), [FILENAME], 'Server 上这个项目的记忆里没有本机那条');
  assert.ok(!existsSync(LOCAL_DIR), '本机原目录还在，会被当成没迁过');
  assert.ok(existsSync(path.join(BACKUP_DIR, FILENAME)), '本机那份没有挪进备份目录');
  assert.ok(existsSync(MARKER), '没有写迁移标记');

  const second = await newSession(page, WS);
  created.push(second);
  await waitSessionIdle(page, second);
  assert.deepEqual(await serverFiles(), [FILENAME], 'Server 上多出了第二份');
});
