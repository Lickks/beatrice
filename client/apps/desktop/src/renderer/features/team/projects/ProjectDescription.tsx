/**
 * 项目详情的描述（照 Multica project-detail 的 ContentEditor，debounceMs 1500）：常驻的所见即所得编辑器，
 * 点哪里光标就落在哪里，没有「编辑 / 保存 / 取消」；停笔 1.5 秒自动保存，离开页面、关窗前补存。
 * 保存失败不关编辑器、不丢字：编辑器里的内容原样留着，下面写失败原因和「重试」，再改一笔也会重新保存。
 * 别人改了描述（项目事件刷新进来）时，自己没有未存的改动才换成新内容。
 * 和任务描述一样：打 `@` 选成员 / 数字员工 / 小队 / 项目 / 任务，打完任务编号变任务提及；粘贴 / 拖进编辑器的文件当场放上传占位
 * （占位不进 Markdown，自动保存不会把它存出去），传完原位换成图片 / 文件卡片（`attachment://<blob_id>`，文件本身存在团队空间的 blob，
 * 数字员工用 attachment_download 取）。项目没有附件记录，所以没有「从正文嵌入」之分；拖到编辑器外圈的文件传完直接插在光标处。
 */
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { decodeTeamError, teamApi } from '../api';
import { FileDropOverlay, uploadFiles, useFileDropZone } from '../issues/attachments';
import { resolveIssueRef } from '../issues/detail/CommentComposer';
import { DESCRIPTION_AUTOSAVE_MS } from '../issues/detail/IssueDescription';
import { useMentionPicker } from '../issues/detail/useMentionPicker';
import type { TeamProject } from './model';

const CommentEditor = lazy(() => import('../comments/CommentEditor').then((m) => ({ default: m.CommentEditor })));

/** 粘贴 / 拖进编辑器的单个文件：传成团队空间的 blob，编辑器把占位原位换成图片 / 文件卡片（项目详情和新建项目的描述共用） */
export async function embedProjectFile(spaceId: string, file: File) {
  try {
    return (await uploadFiles(spaceId, [file]))[0];
  } catch (e) {
    throw new Error(decodeTeamError(e).message);
  }
}

export function ProjectDescription({
  spaceId,
  projectId,
  value,
  onSaved,
}: {
  spaceId: string;
  projectId: string;
  value: string;
  onSaved: (project: TeamProject) => void;
}) {
  const { t } = useTranslation('teamProjects');
  const [editorKey, setEditorKey] = useState(0);
  const [error, setError] = useState('');
  const [uploadError, setUploadError] = useState('');
  const [uploading, setUploading] = useState(false);
  const picker = useMentionPicker({ spaceId, placement: 'below' });
  /** base：服务端上次给的描述；draft：编辑器里现在的内容；saving：有一次保存在路上 */
  const s = useRef({ base: value, draft: value, timer: undefined as ReturnType<typeof setTimeout> | undefined, saving: false, again: false });
  const cb = useRef({ projectId, onSaved });
  cb.current = { projectId, onSaved };

  const save = useCallback(async (): Promise<void> => {
    const st = s.current;
    clearTimeout(st.timer);
    if (st.saving) {
      st.again = true;
      return;
    }
    const sent = st.draft;
    if (sent === st.base) return;
    st.saving = true;
    try {
      const next = await teamApi.patch<TeamProject>(`/team/v1/projects/${cb.current.projectId}`, { description: sent });
      st.base = next.description ?? sent;
      setError('');
      cb.current.onSaved(next);
    } catch (e) {
      setError(decodeTeamError(e).message);
    } finally {
      st.saving = false;
      if (st.again) {
        st.again = false;
        if (st.draft !== st.base) void save();
      }
    }
  }, []);

  useEffect(() => {
    const onHide = () => void save();
    window.addEventListener('pagehide', onHide);
    return () => {
      window.removeEventListener('pagehide', onHide);
      void save();
    };
  }, [save]);

  // 没有未存的改动时，服务端的描述变了（别人改的）：编辑器换成新内容
  useEffect(() => {
    const st = s.current;
    if (value === st.base || st.draft !== st.base) return;
    st.base = value;
    st.draft = value;
    setEditorKey((k) => k + 1);
  }, [value]);

  const onChange = (md: string) => {
    const st = s.current;
    st.draft = md;
    clearTimeout(st.timer);
    st.timer = setTimeout(() => void save(), DESCRIPTION_AUTOSAVE_MS);
  };

  /** 拖到编辑器外圈的文件：传完直接插在光标处 */
  const attachInline = async (files: File[]) => {
    setUploading(true);
    try {
      for (const blob of await uploadFiles(spaceId, files)) picker.editor.current?.insertAttachment(blob);
      setUploadError('');
    } catch (e) {
      setUploadError(decodeTeamError(e).message);
    } finally {
      setUploading(false);
    }
  };
  const drop = useFileDropZone((files) => void attachInline(files));

  return (
    <div className="relative" {...drop.dropZoneProps}>
      {drop.isDragOver && <FileDropOverlay />}
      <Suspense fallback={<div className="min-h-[96px]" />}>
        <CommentEditor
          key={editorKey}
          ref={picker.editor}
          lists
          initial={value}
          label={t('detail.descriptionPlaceholder')}
          className="min-h-[96px] p-1 text-sm"
          onChange={onChange}
          onTrigger={picker.onTrigger}
          onUploadFile={(file) => embedProjectFile(spaceId, file)}
          resolveIssueRef={(ref) => resolveIssueRef(spaceId, ref)}
          onKeyDown={(e) => {
            if (picker.onKeyDown(e)) return true;
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              void save();
              return true;
            }
            return false;
          }}
        />
      </Suspense>
      {picker.popup}
      {uploading && <p className="mt-1 text-xs text-[var(--text-secondary)]">{t('detail.descriptionUploading')}</p>}
      {uploadError && (
        <p role="alert" className="mt-1 text-xs text-[var(--error-fg)]">
          {uploadError}
        </p>
      )}
      {error && (
        <p role="alert" className="mt-1 flex items-center gap-2 text-xs text-[var(--error-fg)]">
          <span>{t('detail.descriptionSaveFailed', { error })}</span>
          <button type="button" className="underline" onClick={() => void save()}>
            {t('detail.descriptionRetry')}
          </button>
        </p>
      )}
    </div>
  );
}
