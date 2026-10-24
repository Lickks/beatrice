import { i18n } from '@/i18n';
import { formatBytes } from '@/features/cc-agent/workdir-browse/lib/fileMeta';
import { toast } from './toast';

export type FileTransferProgress = {
  received: number;
  total: number;
  phase?: 'upload' | 'download';
};

/** One sampler per transfer, shared by toasts and previews. No synthetic progress. */
export function createFileTransferProgressValues() {
  let sample: { time: number; bytes: number; phase: string; speed: number | null } | undefined;
  let lastReceived = 0;
  return (e: FileTransferProgress) => {
    const phase = e.phase ?? 'download';
    const now = performance.now();
    const received = Math.max(0, e.received);
    if (!sample || sample.phase !== phase || received < lastReceived) {
      sample = { time: now, bytes: received, phase, speed: null };
    } else if (now - sample.time >= 800) {
      const speed = ((received - sample.bytes) * 1000) / (now - sample.time);
      sample = { time: now, bytes: received, phase, speed };
    }
    lastReceived = received;
    return {
      // 字节还没到时仍是「正在获取」:远端可能还在准备。
      preparing: phase === 'download' && received === 0,
      percent: e.total > 0 ? Math.min(100, Math.floor((received / e.total) * 100)) : undefined,
      received: formatBytes(received),
      total: formatBytes(Math.max(0, e.total)),
      speed: sample.speed === null ? '—' : `${formatBytes(Math.round(sample.speed))}/s`,
    };
  };
}

export function createFileTransferProgressText(): (e: FileTransferProgress) => string {
  const sample = createFileTransferProgressValues();
  return (e) => {
    const values = sample(e);
    if (values.preparing) return i18n.t('chat.remoteFile.fetching');
    const key = e.phase === 'upload' ? 'uploadProgress' : 'downloadProgress';
    return i18n.t(`chat.remoteFile.${key}${e.total > 0 ? '' : 'Unknown'}`, values);
  };
}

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

export function observeFileTransferProgressText(onProgress: (text: string) => void) {
  const format = createFileTransferProgressText();
  return observeFileTransferProgress((e) => onProgress(format(e)));
}

/**
 * 打开 / 定位 / 复制远程文件共用的进度提示:取回超过 600ms 才弹(缓存命中秒回时零打扰),
 * 显示百分比与速度,完成即撤。提示上的「取消」中止以 `requestId` 发起的 chatFetch;
 * 调用方看 `cancelled` 跳过后续动作和失败提示。
 */
export function createFileTransferToast() {
  let id: string | null = null;
  let cancelled = false;
  let text = i18n.t('chat.remoteFile.fetching');
  const progress = observeFileTransferProgressText((next) => {
    text = next;
    if (id) toast.update(id, text);
  });
  const delayed = setTimeout(() => {
    id = toast.loading(text, {
      action: {
        label: i18n.t('chat.remoteFile.cancelTransfer'),
        onClick: () => {
          // 点完提示自己会关。
          cancelled = true;
          id = null;
          void window.electronAPI.fileBrowser.chatCancel(progress.requestId).catch(() => {});
        },
      },
    });
  }, 600);
  return {
    requestId: progress.requestId,
    get cancelled() {
      return cancelled;
    },
    dispose() {
      clearTimeout(delayed);
      progress.dispose();
      if (id) toast.dismiss(id);
    },
  };
}
