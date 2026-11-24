import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// macOS 验收包沿用 Cindy 的 ad-hoc 签名和 ditto 归档。由内向外签名，
// 保留 Electron framework 的符号链接，并实际启动解压出来的程序。
const nativeMagic = new Set(['cffaedfe', 'feedfacf', 'cafebabe', 'cafebabf']);

function run(command, args) {
  execFileSync(command, args, { stdio: 'inherit' });
}

function signNativeTree(directory, sign, entitlements) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      signNativeTree(target, sign, entitlements);
      if (entry.name.endsWith('.app')) sign(target, entitlements);
      if (entry.name.endsWith('.framework')) sign(target);
    } else if (entry.isFile()) {
      const fd = fs.openSync(target, 'r');
      const header = Buffer.alloc(4);
      try {
        fs.readSync(fd, header, 0, header.length, 0);
      } finally {
        fs.closeSync(fd);
      }
      if (nativeMagic.has(header.toString('hex'))) sign(target);
    }
  }
}

export function finishMacPackage({ packagedDir, artifactDir, baseName, appName, arch, noSign }) {
  const appPath = path.join(packagedDir, `${appName}.app`);
  const contents = path.join(appPath, 'Contents');
  const resourcesDir = path.join(contents, 'Resources');
  run(process.execPath, [
    fileURLToPath(new URL('../../../../scripts/generate-third-party-notices.mjs', import.meta.url)),
    '--macos-arm64', resourcesDir,
  ]);
  const identity = noSign ? '-' : process.env.BEATRICE_MAC_SIGN_IDENTITY?.trim();
  const notaryProfile = process.env.BEATRICE_MAC_NOTARY_PROFILE?.trim();
  if (!noSign && (!identity || !notaryProfile)) {
    throw new Error('正式 Mac 更新包需要 Developer ID Application 签名身份和 notarytool 钥匙串配置。');
  }
  if (!noSign) {
    fs.writeFileSync(path.join(resourcesDir, 'macos-update-enabled'), '1\n');
  }

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'beatrice-mac-package-'));
  const archivePath = path.join(artifactDir, `${baseName}-macos-${arch}.app.zip`);
  try {
    const entitlements = path.join(temp, 'entitlements.plist');
    fs.writeFileSync(entitlements, `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>com.apple.security.cs.allow-jit</key><true/>
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/>
  <key>com.apple.security.cs.disable-library-validation</key><true/>
  <key>com.apple.security.device.audio-input</key><true/>
</dict>
</plist>
`);
    const sign = (target, entitlementFile) => run('/usr/bin/codesign', [
      '--force', '--options', 'runtime', '--sign', identity,
      ...(!noSign ? ['--timestamp'] : []),
      ...(entitlementFile ? ['--entitlements', entitlementFile] : []),
      target,
    ]);
    for (const directory of [
      path.join(contents, 'Frameworks'), path.join(resourcesDir, 'app.asar.unpacked'),
      path.join(resourcesDir, 'tools'),
    ]) {
      signNativeTree(directory, sign, entitlements);
    }
    sign(appPath, entitlements);
    if (!noSign) {
      const notarizationZip = path.join(temp, 'notarization.zip');
      run('/usr/bin/ditto', ['-c', '-k', '--keepParent', appPath, notarizationZip]);
      run('/usr/bin/xcrun', ['notarytool', 'submit', notarizationZip, '--keychain-profile', notaryProfile, '--wait']);
      run('/usr/bin/xcrun', ['stapler', 'staple', appPath]);
      run('/usr/bin/xcrun', ['stapler', 'validate', appPath]);
      run('/usr/sbin/spctl', ['--assess', '--type', 'execute', appPath]);
    }
    run('/usr/bin/ditto', ['-c', '-k', '--keepParent', appPath, archivePath]);

    const extracted = path.join(temp, 'extracted');
    run('/usr/bin/ditto', ['-x', '-k', archivePath, extracted]);
    const extractedApp = path.join(extracted, path.basename(appPath));
    run('/usr/bin/codesign', ['--verify', '--deep', '--strict', extractedApp]);
    run('/usr/bin/lipo', [path.join(extractedApp, 'Contents', 'MacOS', appName), '-verify_arch', arch]);
    run(process.execPath, [
      fileURLToPath(new URL('../smoke-packaged.mjs', import.meta.url)),
      '--platform=darwin', `--arch=${arch}`, `--app-name=${appName}`, `--out-dir=${extracted}`,
    ]);
    let hotfixPath;
    if (!noSign) {
      hotfixPath = path.join(artifactDir, `${baseName}-${arch}-hotfix.zip`);
      fs.copyFileSync(archivePath, hotfixPath);
    }
    return { archivePath, hotfixPath };
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
