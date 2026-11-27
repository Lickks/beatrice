// @vitest-environment jsdom
// 对话输入框的发送钮禁用时说明原因（D-2071 归档只读、D-2072 附件上传中）；空输入是常态的灰，不出提示。
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { upload, readBlob, readBlobThumbnail, saveBlob } = vi.hoisted(() => ({
  upload: vi.fn(), readBlob: vi.fn(), readBlobThumbnail: vi.fn(), saveBlob: vi.fn(),
}));

vi.mock('react-virtuoso', () => import('../../../../../test/vitest/react-virtuoso-stub'));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'zh-CN' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('../../api', async (orig) => ({ ...((await orig()) as object), teamApi: { upload, readBlob, readBlobThumbnail, saveBlob, post: vi.fn(), get: vi.fn(), put: vi.fn(), del: vi.fn(), patch: vi.fn() } }));
vi.mock('../../events', () => ({ useTeamEvents: () => {} }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }));
vi.mock('../../issues/catalog', async (orig) => ({
  ...((await orig()) as object),
  useIssueCatalog: () => ({ actorAvatar: () => undefined, spaceId: 's1', statuses: [], labels: [], properties: [], members: [], employees: [], squads: [], projects: [], loaded: true, me: null, refresh: () => {}, status: () => undefined, actorName: () => '' }),
}));

import { ChatComposer } from '../ChatComposer';
import { TeamApiError } from '../../api';

// Radix 悬停提示在 jsdom 里要 elementFromPoint；jsdom 没有，给个空实现
if (!document.elementFromPoint) document.elementFromPoint = () => null;

afterEach(() => {
  cleanup();
  upload.mockReset();
  readBlob.mockReset();
  readBlobThumbnail.mockReset();
  saveBlob.mockReset();
  vi.unstubAllGlobals();
});

describe('ChatComposer large images', () => {
  const photo = {
    id: 'tblob_photo', filename: 'photo.PNG', size_bytes: 9 * 1024 * 1024,
    content_type: 'application/octet-stream',
  };

  it('shows a thumbnail for a restored large PNG without fetching the original', async () => {
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = vi.fn(() => 'blob:photo-thumbnail');
      static revokeObjectURL = vi.fn();
    });
    vi.stubGlobal('Image', class {
      naturalWidth = 640;
      naturalHeight = 480;
      onload?: () => void;
      set src(_url: string) { queueMicrotask(() => this.onload?.()); }
    });
    let resolveThumbnail!: (bytes: Uint8Array) => void;
    readBlobThumbnail.mockReturnValue(new Promise((resolve) => { resolveThumbnail = resolve; }));
    renderComposer({ value: '', attachments: [photo] });

    const preview = screen.getByRole('button', { name: photo.filename }) as HTMLButtonElement;
    expect(preview.disabled).toBe(true);
    expect((sendButton() as HTMLButtonElement).disabled).toBe(false);
    await act(async () => resolveThumbnail(new Uint8Array([1])));
    await waitFor(() => expect(preview.dataset.thumb).toBe('ready'));
    expect(preview.disabled).toBe(false);
    expect(readBlobThumbnail).toHaveBeenCalledWith(photo.id, expect.any(AbortSignal));
    expect(readBlob).not.toHaveBeenCalled();
  });

  it.each(['team_thumbnail_unavailable', 'team_blob_not_found'])(
    'offers a file chip without fetching the original when the thumbnail fails (%s)',
    async (code) => {
      readBlobThumbnail.mockRejectedValue(new TeamApiError('Cannot load thumbnail', code, 404));
      renderComposer({ attachments: [photo] });
      await waitFor(() => expect(screen.queryByRole('button', { name: photo.filename })?.getAttribute('data-thumb')).toBeNull());
      expect(screen.getByRole('button', { name: photo.filename })).toBeTruthy();
      expect(readBlobThumbnail).toHaveBeenCalledWith(photo.id, expect.any(AbortSignal));
      expect(readBlob).not.toHaveBeenCalled();
      saveBlob.mockResolvedValue(false);
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'attachment.download' })));
      expect(saveBlob).toHaveBeenCalledWith(photo.id, photo.filename);
    },
  );

  it.each([
    { filename: 'oversize.png', size_bytes: 30 * 1024 * 1024 + 1, content_type: 'image/png' },
    { filename: 'animation.gif', size_bytes: 9 * 1024 * 1024, content_type: 'image/gif' },
  ])('keeps $filename downloadable without reading it in the background', async (file) => {
    renderComposer({ attachments: [{ ...photo, ...file }] });
    expect(screen.getByText(file.filename).closest('[data-chat-attachment-thumb]')).toBeNull();
    expect(readBlobThumbnail).not.toHaveBeenCalled();
    expect(readBlob).not.toHaveBeenCalled();
    saveBlob.mockResolvedValue(false);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'attachment.download' })));
    expect(saveBlob).toHaveBeenCalledWith(photo.id, file.filename);
  });

  it('keeps normal text files on their existing draft surface', () => {
    renderComposer({ attachments: [{ ...photo, filename: 'notes.txt', content_type: 'text/plain', size_bytes: 10 }] });
    expect(screen.getByText('notes.txt')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'attachment.download' })).toBeNull();
  });

  it('can download the original when a small image cannot be decoded', async () => {
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = vi.fn(() => 'blob:damaged-photo');
      static revokeObjectURL = vi.fn();
    });
    vi.stubGlobal('Image', class {
      onerror?: () => void;
      set src(_url: string) { queueMicrotask(() => this.onerror?.()); }
    });
    readBlob.mockResolvedValue(new Uint8Array([1]));
    saveBlob.mockResolvedValue(false);
    const damaged = { ...photo, id: 'tblob_damaged', size_bytes: 1 };
    renderComposer({ attachments: [damaged] });
    const download = await screen.findByRole('button', { name: 'attachment.download' });
    await act(async () => fireEvent.click(download));
    expect(saveBlob).toHaveBeenCalledWith(damaged.id, damaged.filename);
    expect(readBlobThumbnail).not.toHaveBeenCalled();
  });
});

function renderComposer(props: Partial<ComponentProps<typeof ChatComposer>> = {}) {
  return render(
    <ChatComposer
      spaceId="s1"
      value="你好"
      onChange={() => {}}
      attachments={[]}
      onAttachments={() => {}}
      name="Eve"
      employees={[]}
      onPickEmployee={() => {}}
      disabled={false}
      running={false}
      sending={false}
      error={null}
      projects={[]}
      projectId={null}
      onProject={() => {}}
      onSend={() => {}}
      onStop={() => {}}
      {...props}
    />,
  );
}

const sendButton = () => screen.getByRole('button', { name: 'input.send' });

describe('ChatComposer 发送钮的禁用原因', () => {
  it('只读（归档）时禁用，悬停写出只读原因', async () => {
    renderComposer({ disabled: true, disabledText: '对话已归档，只读。取消归档后可以继续发送。', action: undefined });
    expect((sendButton() as HTMLButtonElement).disabled).toBe(true);
    fireEvent.pointerMove(sendButton());
    expect((await screen.findByRole('tooltip', {}, { timeout: 2000 })).textContent).toBe('对话已归档，只读。取消归档后可以继续发送。');
  });

  it('附件还在上传时禁用，悬停写「附件上传完才能发送」', async () => {
    upload.mockReturnValue(new Promise(() => {}));
    renderComposer({ value: '', attachments: [] });
    const file = new File(['x'], 'a.txt', { type: 'text/plain' });
    const input = screen.getByRole('textbox', { name: 'input.label' });
    await act(async () => {
      fireEvent.drop(input, { dataTransfer: { files: [file], types: ['Files'] } });
    });
    await waitFor(() => expect(upload).toHaveBeenCalled());
    expect((sendButton() as HTMLButtonElement).disabled).toBe(true);
    fireEvent.pointerMove(sendButton());
    expect((await screen.findByRole('tooltip', {}, { timeout: 2000 })).textContent).toBe('input.sendWaitUpload');
  });

  it('输入框有字、能发送时，悬停发送钮不出提示', async () => {
    renderComposer();
    expect((sendButton() as HTMLButtonElement).disabled).toBe(false);
    fireEvent.pointerMove(sendButton());
    await new Promise((r) => setTimeout(r, 300));
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('输入框空着（没有附件）也不出提示：空是常态的灰', async () => {
    renderComposer({ value: '' });
    expect((sendButton() as HTMLButtonElement).disabled).toBe(true);
    fireEvent.pointerMove(sendButton());
    await new Promise((r) => setTimeout(r, 300));
    expect(screen.queryByRole('tooltip')).toBeNull();
  });
});

describe('ChatComposer 两批附件', () => {
  it('先后拖进两批：第一批传完、第二批还在传时仍不能发送，两批都传完才放开', async () => {
    const pending: Array<(v: unknown) => void> = [];
    upload.mockImplementation(() => new Promise((r) => pending.push(r)));
    renderComposer({ value: '看附件', attachments: [] });
    const input = screen.getByRole('textbox', { name: 'input.label' });
    for (const name of ['a.txt', 'b.txt']) {
      await act(async () => {
        fireEvent.drop(input, { dataTransfer: { files: [new File(['x'], name, { type: 'text/plain' })], types: ['Files'] } });
      });
    }
    await waitFor(() => expect(pending).toHaveLength(2));
    await act(async () => pending[0]({ id: 'tblob_a', filename: 'a.txt', size_bytes: 1, content_type: 'text/plain' }));
    expect((sendButton() as HTMLButtonElement).disabled).toBe(true);
    await act(async () => pending[1]({ id: 'tblob_b', filename: 'b.txt', size_bytes: 1, content_type: 'text/plain' }));
    await waitFor(() => expect((sendButton() as HTMLButtonElement).disabled).toBe(false));
  });
});

describe('ChatComposer folder attachments', () => {
  it.each(['drop', 'paste', 'drop without items', 'paste without an entry'])('uploads the native folder path for %s', async (inputKind) => {
    const folder = new File([], '资料');
    const blob = { id: 'tblob_folder', filename: '资料.zip', size_bytes: 32, content_type: 'application/zip' };
    const uploadFolder = vi.fn().mockResolvedValue({ blob, skippedDirs: [] });
    vi.stubGlobal('electronAPI', {
      team: { uploadFolder },
      getFilePath: () => 'C:\\资料',
      localDb: { sessionShare: { classifyPath: vi.fn().mockResolvedValue({ kind: 'directory' }) } },
    });
    const onAttachments = vi.fn();
    renderComposer({ onAttachments });
    const input = screen.getByRole('textbox', { name: 'input.label' });
    const transfer = {
      files: [folder],
      items: inputKind === 'drop without items' ? [] : [{
        kind: 'file', getAsFile: () => folder,
        webkitGetAsEntry: () => inputKind === 'paste without an entry' ? null : { isDirectory: true },
      }],
      types: ['Files'],
      getData: () => '',
    };
    if (inputKind.startsWith('paste')) fireEvent.paste(input, { clipboardData: transfer });
    else fireEvent.drop(input, { dataTransfer: transfer });
    await waitFor(() => expect(onAttachments).toHaveBeenCalledWith([blob]));
    expect(uploadFolder).toHaveBeenCalledExactlyOnceWith('s1', 'C:\\资料', { dataOwnerId: null, ownerGeneration: 0 });
    expect(upload).not.toHaveBeenCalled();
  });

  it('streams an ordinary disk attachment via its native path', async () => {
    const localPath = 'C:\\work\\file.txt';
    vi.stubGlobal('electronAPI', { getFilePath: () => localPath });
    const file = new File(['text'], 'file.txt', { type: 'text/plain' });
    upload.mockResolvedValue({ id: 'tblob_file', filename: file.name, size_bytes: 4, content_type: file.type });
    renderComposer();
    fireEvent.drop(screen.getByRole('textbox', { name: 'input.label' }), {
      dataTransfer: { files: [file], items: [], types: ['Files'] },
    });
    await waitFor(() => expect(upload).toHaveBeenCalledWith('s1', {
      filePath: localPath, filename: file.name, contentType: file.type, chatAttachmentOwner: { dataOwnerId: null, ownerGeneration: 0 },
    }));
  });
});
