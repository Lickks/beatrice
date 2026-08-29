import { beforeEach, describe, expect, it, vi } from 'vitest';

const uploadLocal = vi.fn();
const getFilePath = vi.fn();
const cacheImageFromPath = vi.fn();

beforeEach(() => {
  uploadLocal.mockReset();
  getFilePath.mockReset();
  cacheImageFromPath.mockReset();
  (globalThis as unknown as { window: unknown }).window = {
    electronAPI: {
      fileBrowser: { uploadLocal },
      getFilePath,
      cacheImageFromPath,
    },
  };
});

describe('uploadComposerFilesToAwbWorkspace', () => {
  it('uploads local paths under uploads/ and returns workspace-relative attachments', async () => {
    getFilePath.mockReturnValue('C:\\\\tmp\\\\note.md');
    uploadLocal.mockResolvedValue({
      ok: true,
      uploaded: [{ relPath: 'uploads/note.md', size: 12 }],
      errors: [],
    });

    const { uploadComposerFilesToAwbWorkspace } = await import('../awbComposerUpload');
    const file = { name: 'note.md' } as File;
    const result = await uploadComposerFilesToAwbWorkspace({
      workdir: 'awb://default',
      files: [file],
    });

    expect(uploadLocal).toHaveBeenCalledWith(
      expect.objectContaining({
        workdir: 'awb://default',
        remoteHostId: 'awb',
        destDir: 'uploads',
        localPaths: ['C:\\\\tmp\\\\note.md'],
      }),
    );
    expect(result.attachments).toHaveLength(1);
    expect(result.attachments[0]?.path).toBe('uploads/note.md');
    expect(result.attachments[0]?.name).toBe('note.md');
    expect(result.errors).toEqual([]);
  });

  // 钉钉/微信复制图片给的是 FileDrop(本地临时文件路径),走的是这条上传路径而不是
  // 位图粘贴。草稿态没有 sessionId,预览照样要出,否则托盘只剩一张文件卡。
  it('caches an image preview even without a session id', async () => {
    getFilePath.mockReturnValue('C:\\tmp\\9b4a46.png');
    uploadLocal.mockResolvedValue({
      ok: true,
      uploaded: [{ relPath: 'uploads/9b4a46.png', size: 6749 }],
      errors: [],
    });
    cacheImageFromPath.mockResolvedValue({ url: 'cindy-media://blobs/abc.png', filename: 'abc.png' });

    const { uploadComposerFilesToAwbWorkspace } = await import('../awbComposerUpload');
    const result = await uploadComposerFilesToAwbWorkspace({
      workdir: 'awb://default',
      files: [{ name: '9b4a46.png' } as File],
    });

    expect(cacheImageFromPath).toHaveBeenCalledWith(
      expect.objectContaining({ sourcePath: 'C:\\tmp\\9b4a46.png' }),
    );
    expect(result.attachments[0]?.category).toBe('image');
    expect(result.attachments[0]?.previewUrl).toBe('cindy-media://blobs/abc.png');
  });

  // 服务端若给回不同的落盘名,文件名反查会落空;同序下标兜底必须仍能出预览。
  it('falls back to positional matching when the server renames the upload', async () => {
    getFilePath.mockReturnValue('C:\\tmp\\9b4a46.png');
    uploadLocal.mockResolvedValue({
      ok: true,
      uploaded: [{ relPath: 'uploads/srv_renamed.png', size: 6749 }],
      errors: [],
    });
    cacheImageFromPath.mockResolvedValue({ url: 'cindy-media://blobs/def.png', filename: 'def.png' });

    const { uploadComposerFilesToAwbWorkspace } = await import('../awbComposerUpload');
    const result = await uploadComposerFilesToAwbWorkspace({
      workdir: 'awb://default',
      files: [{ name: '9b4a46.png' } as File],
    });

    expect(result.attachments[0]?.previewUrl).toBe('cindy-media://blobs/def.png');
  });

  it('surfaces upload failures', async () => {
    getFilePath.mockReturnValue('C:\\\\tmp\\\\a.png');
    uploadLocal.mockResolvedValue({ ok: false, message: 'boom' });
    const { uploadComposerFilesToAwbWorkspace } = await import('../awbComposerUpload');
    const result = await uploadComposerFilesToAwbWorkspace({
      workdir: 'awb://default',
      files: [{ name: 'a.png' } as File],
    });
    expect(result.attachments).toEqual([]);
    expect(result.errors[0]?.message).toContain('boom');
  });
});
