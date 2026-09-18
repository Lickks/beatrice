/**
 * 跨平台 optional 依赖矩阵 —— 单一来源。
 *
 * 原先由根 package.json 的 `pnpm.supportedArchitectures` 声明，pnpm install 自动
 * 按它叉乘装出全部目标平台的 optional 依赖。bun 没有这个配置项，只有 `--os` /
 * `--cpu` 命令行旗标，所以矩阵挪到这里，由 bun-install.mjs 与 ensure-deps.mjs 共用。
 *
 * 三处消费这个矩阵，改这里必须同时确认它们：
 *   - scripts/bun-install.mjs —— 安装时传旗标
 *   - scripts/ensure-deps.mjs —— 自愈重装时传旗标
 *   - scripts/generate-third-party-notices.mjs —— 按矩阵叉乘收集许可证闭包
 *
 * libc 只声明 glibc：bun 在 --os=linux 时会把 glibc 与 musl 变体都装出来，
 * 与 pnpm 的 supportedArchitectures.libc 行为一致，无需单独传旗标。
 */
export const SUPPORTED_ARCHITECTURES = {
  os: ["win32", "darwin", "linux"],
  cpu: ["x64", "arm64"],
  libc: ["glibc"],
};

/**
 * 把矩阵展开成 bun install 的平台旗标。
 * @returns {string[]} 例如 ["--os=win32", "--os=darwin", "--os=linux", "--cpu=x64", "--cpu=arm64"]
 */
export function platformFlagArgs(architectures = SUPPORTED_ARCHITECTURES) {
  return [
    ...architectures.os.map((os) => `--os=${os}`),
    ...architectures.cpu.map((cpu) => `--cpu=${cpu}`),
  ];
}
