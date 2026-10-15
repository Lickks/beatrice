export type FileTransferProgress = {
  received: number;
  total: number;
  phase?: 'upload' | 'download';
};

/**
 * 发起取回前先订阅,再把 requestId 带进 IPC:只凭路径分不清同一文件的并发取回
 * (侧栏预览和聊天里的预览同时拉同一个大文件)。
 */
export function observeFileTransferProgress(onProgress: (event: FileTransferProgress) => void) {
  const requestId = crypto.randomUUID();
  let disposed = false;
  const unsubscribe = window.electronAPI.fileBrowser.onTransferProgress((e) => {
    if (!disposed && e.requestId === requestId) onProgress(e);
  });
  return {
    requestId,
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribe();
    },
  };
}
