import fs from 'node:fs/promises';
import path from 'node:path';

const output = process.argv[2];
if (!output) throw new Error('Usage: bun build.mjs <output directory>');
const result = await Bun.build({
  entrypoints: [path.join(import.meta.dir, 'cli.ts')],
  outdir: path.resolve(output),
  naming: 'migration.mjs',
  target: 'node',
  plugins: [{
    name: 'portable-media-profile',
    setup(build) {
      build.onResolve({ filter: /^electron$/ }, () => ({
        path: path.join(import.meta.dir, 'electron-profile.ts'),
      }));
    },
  }],
});
if (!result.success) throw new AggregateError(result.logs, 'Could not build migration tool');

for (const [source, destination] of [
  ['Export.cmd', '导出个人会话.cmd'],
  ['Import.cmd', '导入个人会话.cmd'],
  ['使用说明.txt', '使用说明.txt'],
]) {
  const text = await fs.readFile(path.join(import.meta.dir, source), 'utf8');
  await fs.writeFile(path.join(output, destination), text.replaceAll('\r\n', '\n').replaceAll('\n', '\r\n'));
}

const windowsRuntimeZip = process.argv[3];
if (windowsRuntimeZip) {
  const { default: JSZip } = await import('jszip');
  const runtime = await JSZip.loadAsync(await fs.readFile(windowsRuntimeZip));
  const exe = Object.keys(runtime.files).find(name => /^node-v[\d.]+-win-x64\/node\.exe$/.test(name));
  if (!exe) throw new Error('Expected an official Node.js Windows x64 ZIP');
  const license = runtime.file(exe.replace(/node\.exe$/, 'LICENSE'));
  if (!license) throw new Error('Missing Node.js license');
  const bundle = new JSZip();
  bundle.file('node.exe', await runtime.file(exe).async('nodebuffer'));
  bundle.file('LICENSE', await license.async('nodebuffer'));
  bundle.file('migration.mjs', await fs.readFile(path.join(output, 'migration.mjs')));
  await fs.writeFile(path.join(output, 'MigrationRuntime.zip'), await bundle.generateAsync({
    type: 'nodebuffer', compression: 'DEFLATE',
  }));
}
