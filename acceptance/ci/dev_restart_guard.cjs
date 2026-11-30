const path = require('node:path');
const { spawnSync } = require('node:child_process');

// The outer dev lock loads this from outside the checkout before running saved task commands.
if (require.main !== module && /restart-desktop-remote\.mjs$/i.test(path.basename(process.argv[1] || ''))) {
  console.error('本机取证锁只允许复用 Beatrice-dev。纯界面取证请走 dev_renderer_check.mjs；启动或重启使用独立入口。');
  process.exit(78);
}

function sharedDevState(report, userData, now = Date.now()) {
  const normalized = (value) => String(value ?? '').replace(/\\/g, '/').toLowerCase();
  const observed = (entry) => entry.ready || entry.processObserved || entry.source === 'process-scan' ||
    (entry.state === 'starting' && now - entry.updatedAtMs < 300_000);
  const candidates = report.instances.filter((entry) =>
    normalized(entry.userDataDir) === normalized(userData) ||
    (!entry.userDataDir && normalized(entry.rootDir) === normalized(report.expected.rootDir)));
  if (candidates.some((entry) => entry.ready)) return 'ready';
  if (candidates.some(observed)) return 'unready';
  if (report.instances.some((entry) => observed(entry) &&
    normalized(entry.rootDir) === normalized(report.expected.rootDir))) return 'conflict';
  return 'stopped';
}

if (require.main === module && process.argv[2] === '--check-start') {
  try {
    const userData = path.join(process.env.APPDATA, 'Beatrice-dev');
    const report = spawnSync(process.execPath, ['scripts/desktop-whoami.mjs',
      '--json', '--all', '--user-data-dir', userData], { encoding: 'utf8' });
    if (![0, 1].includes(report.status)) throw new Error('无法读取本机开发版实例。');
    const instances = JSON.parse(report.stdout);
    if (!instances.processScanOk) throw new Error('本机进程状态未确认，请检查后再启动。');
    const state = sharedDevState(instances, userData);
    if (state === 'ready') {
      console.log('Beatrice-dev 已就绪，继续使用当前窗口。');
      process.exitCode = 3;
    } else if (state === 'unready') {
      console.error('Beatrice-dev 进程已存在但尚未就绪，请检查启动状态。');
      process.exitCode = 78;
    } else if (state === 'conflict') {
      console.error('当前检出运行着其他开发实例，请核对归属后再启动。');
      process.exitCode = 78;
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { sharedDevState };
