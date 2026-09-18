/**
 * Windows x64 安装目标 —— 单一来源。
 *
 * 客户端只发行 win32-x64，install 也只装这一组 optional 依赖。bun 没有
 * supportedArchitectures 这类配置项，只能靠 `--os` / `--cpu` 命令行旗标，
 * 所以目标写在这里，由下面三处共用：
 *   - scripts/bun-install.mjs —— 安装时传旗标
 *   - scripts/ensure-deps.mjs —— 自愈重装时传旗标
 *   - scripts/generate-third-party-notices.mjs —— 按目标收集许可证闭包
 */
export const WINDOWS_INSTALL_TARGET = {
  os: "win32",
  cpu: "x64",
};

/**
 * bun install 的安装目标旗标。
 * @returns {string[]} ["--os=win32", "--cpu=x64"]
 */
export function windowsInstallTargetArgs() {
  return [
    `--os=${WINDOWS_INSTALL_TARGET.os}`,
    `--cpu=${WINDOWS_INSTALL_TARGET.cpu}`,
  ];
}
