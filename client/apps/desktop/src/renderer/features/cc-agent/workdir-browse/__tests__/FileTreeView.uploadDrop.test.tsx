// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

// 拖拽上传需要 read dropped File → absolute path。
const getFilePathMock = vi.fn((file: File) => `C:\\dropped\\${file.name}`);

Object.defineProperty(window, 'electronAPI', {
  value: { getFilePath: getFilePathMock },
  writable: true,
});

import { FileTreeView } from '../FileTreeView';
import type { DirEntry, UseFileTreeReturn } from '../hooks/useFileTree';

const entries: DirEntry[] = [
  { name: 'cat.png', relPath: 'cat.png', type: 'file', size: 10, mtimeMs: 1 },
  { name: 'docs', relPath: 'docs', type: 'directory', size: 0, mtimeMs: 2 },
];

function makeTree(expanded: Set<string> = new Set([''])): UseFileTreeReturn {
  return {
    entries: new Map([
      ['', entries],
      ['docs', [{ name: 'readme.md', relPath: 'docs/readme.md', type: 'file', size: 5, mtimeMs: 3 }]],
    ]),
    expanded,
    loadingPaths: new Set(),
    initialLoading: false,
    loadError: null,
    toggleFolder: vi.fn(),
    collapseAll: vi.fn(),
    refresh: vi.fn(async () => undefined),
    expandToPath: vi.fn(async () => undefined),
  };
}

function makeFileTransfer(...names: string[]): DataTransfer {
  const files = names.map((n) => new File([n], n));
  return {
    types: ['Files'],
    files,
    items: [],
  } as unknown as DataTransfer;
}

afterEach(() => cleanup());

describe('FileTreeView external-file upload drop', () => {
  it('uploads dropped files to the workdir root via onUploadDrop', () => {
    const onUploadDrop = vi.fn();
    const { container } = render(
      <FileTreeView
        tree={makeTree()}
        selectedPath={null}
        onSelectFile={vi.fn()}
        onUploadDrop={onUploadDrop}
      />,
    );

    fireEvent.drop(container.firstElementChild!, {
      dataTransfer: makeFileTransfer('a.png', 'b.txt'),
    });

    expect(onUploadDrop).toHaveBeenCalledWith('', [
      'C:\\dropped\\a.png',
      'C:\\dropped\\b.txt',
    ]);
  });

  it('uploads dropped files into the hovered folder', () => {
    const onUploadDrop = vi.fn();
    const { container } = render(
      <FileTreeView
        tree={makeTree()}
        selectedPath={null}
        onSelectFile={vi.fn()}
        onUploadDrop={onUploadDrop}
      />,
    );
    const docsRow = container.querySelector<HTMLElement>('[data-relpath="docs"]')!;

    fireEvent.drop(docsRow, {
      dataTransfer: makeFileTransfer('logo.png'),
    });

    expect(onUploadDrop).toHaveBeenCalledWith('docs', ['C:\\dropped\\logo.png']);
  });

  it('shows the copy drop-effect and drop-target ring on dragover', () => {
    const onUploadDrop = vi.fn();
    const { container } = render(
      <FileTreeView
        tree={makeTree()}
        selectedPath={null}
        onSelectFile={vi.fn()}
        onUploadDrop={onUploadDrop}
      />,
    );
    const docsRow = container.querySelector<HTMLElement>('[data-relpath="docs"]')!;

    fireEvent.dragOver(docsRow, {
      dataTransfer: {
        types: ['Files'],
        files: [],
        items: [],
        dropEffect: '',
      } as unknown as DataTransfer,
    });

    expect(docsRow.className).toContain('ring-[var(--focus-ring)]');
  });

  it('keeps tree-move drop behavior when only a tree-move payload is present', () => {
    const onMoveEntry = vi.fn();
    const onUploadDrop = vi.fn();
    const { container } = render(
      <FileTreeView
        tree={makeTree()}
        selectedPath={null}
        onSelectFile={vi.fn()}
        onMoveEntry={onMoveEntry}
        onUploadDrop={onUploadDrop}
      />,
    );
    const catRow = container.querySelector<HTMLElement>('[data-relpath="cat.png"]')!;

    fireEvent.drop(catRow, {
      dataTransfer: {
        types: ['application/x-beatrice-tree-move'],
        files: [],
        items: [],
      } as unknown as DataTransfer,
    });

    // 非 Files payload:不上传。
    expect(onUploadDrop).not.toHaveBeenCalled();
  });
});
