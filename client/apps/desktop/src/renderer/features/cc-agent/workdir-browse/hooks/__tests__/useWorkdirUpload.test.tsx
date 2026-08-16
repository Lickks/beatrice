// @vitest-environment jsdom

import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  uploadLocal: vi.fn(),
  showOpenFile: vi.fn(),
  onUploadProgress: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (_key: string, values?: { defaultValue?: string }) => values?.defaultValue ?? _key }) }));
vi.mock('@/lib/fileBrowserTransport', () => ({ fileBrowserApiFor: () => ({ uploadLocal: mocks.uploadLocal }) }));
vi.mock('@/lib/toast', () => ({ toast: { success: mocks.toastSuccess, warning: vi.fn(), error: vi.fn() } }));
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
