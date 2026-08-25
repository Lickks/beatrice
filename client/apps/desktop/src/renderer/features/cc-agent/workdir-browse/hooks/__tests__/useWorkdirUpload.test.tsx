// @vitest-environment jsdom

import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  uploadLocal: vi.fn(),
  showOpenFile: vi.fn(),
  onUploadProgress: vi.fn(),
  toastSuccess: vi.fn(),
  toastWarning: vi.fn(),
  toastError: vi.fn(),
}));

// Interpolates {{placeholders}} like i18next does, so assertions can check the
// rendered toast text rather than the raw template.
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      String(values?.defaultValue ?? key).replace(
        /\{\{(\w+)\}\}/g,
        (whole, name: string) => (values && name in values ? String(values[name]) : whole),
      ),
  }),
}));
vi.mock('@/lib/fileBrowserTransport', () => ({ fileBrowserApiFor: () => ({ uploadLocal: mocks.uploadLocal }) }));
vi.mock('@/lib/toast', () => ({ toast: { success: mocks.toastSuccess, warning: mocks.toastWarning, error: mocks.toastError } }));
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ warn: vi.fn() }) }));

import { useWorkdirUpload } from '../useWorkdirUpload';

describe('useWorkdirUpload progress loop', () => {
  let progressListener: (event: Record<string, unknown>) => void;
  const tree = { refresh: vi.fn(), expandToPath: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    tree.refresh.mockResolvedValue(undefined);
    tree.expandToPath.mockResolvedValue(undefined);
    mocks.showOpenFile.mockResolvedValue({ success: true, paths: ['C:/tmp/a.txt'] });
    mocks.onUploadProgress.mockImplementation((cb) => {
      progressListener = cb;
      return vi.fn();
    });
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      dialog: { showOpenFile: mocks.showOpenFile },
      fileBrowser: { onUploadProgress: mocks.onUploadProgress, uploadLocal: mocks.uploadLocal },
    };
  });

  it('sets preparing immediately, correlates progress by uploadId, and closes on completion', async () => {
    let resolveUpload!: (value: { ok: true; uploaded: []; errors: [] }) => void;
    mocks.uploadLocal.mockImplementation(() => new Promise((resolve) => { resolveUpload = resolve; }));
    const { result } = renderHook(() => useWorkdirUpload({ workdir: 'C:/repo', tree }));

    let pending!: Promise<void>;
    await act(async () => { pending = result.current.uploadFiles(''); });
    expect(result.current.progress?.phase).toBe('preparing');
    const uploadId = result.current.progress?.uploadId;
    expect(uploadId).toBeTruthy();
    expect(mocks.uploadLocal).toHaveBeenCalledWith(expect.objectContaining({ uploadId }));

    act(() => progressListener({
      uploadId: 'other', workdir: 'C:/repo', phase: 'uploading', totalFiles: 9,
      totalBytes: 9, completedFiles: 9, completedBytes: 9, currentPath: 'wrong', errors: [],
    }));
    expect(result.current.progress?.phase).toBe('preparing');

    act(() => progressListener({
      uploadId, workdir: 'C:/repo', phase: 'uploading', totalFiles: 2,
      totalBytes: 30, completedFiles: 1, completedBytes: 10, currentPath: 'a.txt', errors: [],
    }));
    expect(result.current.progress).toEqual(expect.objectContaining({ completedFiles: 1, completedBytes: 10, currentPath: 'a.txt' }));

    await act(async () => { resolveUpload({ ok: true, uploaded: [], errors: [] }); await pending; });
    expect(result.current.progress).toBeNull();
    expect(tree.refresh).toHaveBeenCalledTimes(1);
  });

  it('guards duplicate starts while an upload is active', async () => {
    let resolveUpload!: (value: { ok: true; uploaded: []; errors: [] }) => void;
    mocks.uploadLocal.mockImplementation(() => new Promise((resolve) => { resolveUpload = resolve; }));
    const { result } = renderHook(() => useWorkdirUpload({ workdir: 'C:/repo', tree }));

    let first!: Promise<void>;
    await act(async () => { first = result.current.uploadFiles(''); });
    await act(async () => { await result.current.uploadFiles('nested'); });
    expect(mocks.showOpenFile).toHaveBeenCalledTimes(1);
    expect(mocks.uploadLocal).toHaveBeenCalledTimes(1);

    await act(async () => { resolveUpload({ ok: true, uploaded: [], errors: [] }); await first; });
    await waitFor(() => expect(result.current.isUploading).toBe(false));
  });
});

describe('useWorkdirUpload oversize rejection', () => {
  const tree = { refresh: vi.fn(), expandToPath: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    tree.refresh.mockResolvedValue(undefined);
    tree.expandToPath.mockResolvedValue(undefined);
    mocks.showOpenFile.mockResolvedValue({ success: true, paths: ['C:/tmp/big.bin'] });
    mocks.onUploadProgress.mockImplementation(() => vi.fn());
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      dialog: { showOpenFile: mocks.showOpenFile },
      fileBrowser: { onUploadProgress: mocks.onUploadProgress, uploadLocal: mocks.uploadLocal },
    };
  });

  // Nothing was uploaded, so the tree is untouched and there is no success to report.
  it('names the oversize files, skips the success toast, and does not refresh', async () => {
    mocks.uploadLocal.mockResolvedValue({
      ok: false,
      code: 'FS_TOO_LARGE',
      limit: 1024,
      oversized: [{ localPath: 'C:/tmp/big.bin', size: 4096 }],
      message: 'file too large',
      uploaded: [],
      errors: [],
    });
    const { result } = renderHook(() => useWorkdirUpload({ workdir: 'C:/repo', tree }));

    await act(async () => { await result.current.uploadFiles(''); });

    expect(mocks.toastSuccess).not.toHaveBeenCalled();
    expect(tree.refresh).not.toHaveBeenCalled();
    const text = String(mocks.toastError.mock.calls[0]?.[0] ?? '');
    expect(text).toContain('big.bin');
    expect(text).toContain('4.0 KB');
    expect(text).toContain('1.0 KB');
    expect(result.current.progress).toBeNull();
  });

  it('uses the folder-level message when no single file is named', async () => {
    mocks.uploadLocal.mockResolvedValue({
      ok: false,
      code: 'FS_TOO_LARGE',
      limit: 2048,
      packedBytes: 4096,
      oversized: [],
      message: 'packed folder too large',
      uploaded: [],
      errors: [],
    });
    const { result } = renderHook(() => useWorkdirUpload({ workdir: 'C:/repo', tree }));

    await act(async () => { await result.current.uploadFiles(''); });

    expect(mocks.toastSuccess).not.toHaveBeenCalled();
    const text = String(mocks.toastError.mock.calls[0]?.[0] ?? '');
    expect(text).toContain('文件夹整体');
    expect(text).toContain('4.0 KB');
    expect(text).toContain('2.0 KB');
    expect(text).toContain('超出');
  });
});
