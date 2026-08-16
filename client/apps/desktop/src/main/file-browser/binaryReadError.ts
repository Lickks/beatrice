/**
 * readFile 的「这是二进制」合同信号。
 * 本地 / SSH file-service 抛 BINARY_FILE;AWB Server fs_read 抛 fs_binary。
 * 渲染层只认 BINARY_FILE,所以 IPC 边界必须先归一。
 */
export function isBinaryFileReadError(error: unknown): boolean {
  const code =
    error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
      ? error.code
      : '';
  return code === 'BINARY_FILE' || code === 'fs_binary';
}
