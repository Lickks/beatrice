/**
 * 添加 / 编辑项目资源（Multica project-resources-section + github-ref-dialog 的 Beatrice 版）：
 *
 * - AWB 项目：从 Git 仓库（地址 + 可选 ref）/ 从本机文件夹上传（main 打 zip 传 blob）/ 空目录
 * - SSH 项目：主机 id + 绝对目录；主机是数字员工自己 ~/.ssh 里登记的，候选取自能看到的员工
 *
 * 编辑也能换成四种里的任意一种（服务端不让改 AWB / SSH，跨这两类时由调用方用新资源替换旧的）；
 * 资源最近一次拉取失败过（failure）时，把出问题的字段标红、下面写原因，改了这个字段就不再标。
 * Git 地址格式不对（或带了令牌）时字段下面写红字，保存按钮不可点。
 * 输入框里按回车 = 点保存；地址框里贴浏览器地址栏的 `…/tree/分支`（GitLab 是 `…/-/tree/分支`）、或敲完离开输入框时，会自动拆成仓库地址和 ref
 * （手敲过程中不拆，免得敲到 `/tree/m` 就被截断）。
 */
import { useEffect, useMemo, useState, type ClipboardEvent, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented-control';

import { teamApi } from '../api';
import type { TeamRun } from '../issues/types';
import { Field, ProjectDialog } from './controls';
import { type ResourceInput, type TeamProjectResource, gitUrlProblem, resourceMode, runErrorDetail, splitGitUrlRef } from './model';

type Choice = 'git' | 'upload' | 'empty' | 'ssh';

interface HostCandidate {
  id: string;
  label: string;
}

function initialChoice(res?: ResourceInput): Choice {
  if (!res) return 'git';
  if (res.kind === 'ssh') return 'ssh';
  return 'source' in res.ref ? res.ref.source : 'git';
}

function str(ref: unknown, key: string): string {
  const value = (ref as Record<string, unknown> | undefined)?.[key];
  return typeof value === 'string' ? value : '';
}

async function loadHostCandidates(spaceId: string): Promise<HostCandidate[]> {
  const employees = await teamApi.get<Array<{ id: string; name: string }>>(`/team/v1/spaces/${spaceId}/employees`).catch(() => []);
  const lists = await Promise.all(
    employees.map((e) =>
      teamApi
        .get<Array<{ id: string; host: string; user?: string; port?: number }>>(`/team/v1/employees/${e.id}/ssh-hosts`)
        .then((hosts) => (Array.isArray(hosts) ? hosts : []).map((h) => ({ id: h.id, label: `${e.name} · ${h.user ? `${h.user}@` : ''}${h.host}` })))
        .catch(() => [] as HostCandidate[]),
    ),
  );
  const seen = new Set<string>();
  return lists.flat().filter((h) => (seen.has(h.id) ? false : (seen.add(h.id), true)));
}

export function ResourceDialog({
  open,
  onOpenChange,
  spaceId,
  initial,
  failure,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  spaceId: string;
  /** 编辑时传入 */
  initial?: TeamProjectResource;
  /** 这个资源最近一次拉取失败的运行（见 resourceFailure） */
  failure?: TeamRun;
  onSubmit: (input: ResourceInput) => Promise<void>;
}) {
  const { t } = useTranslation('teamProjects');
  return (
    <ProjectDialog open={open} onOpenChange={onOpenChange} title={initial ? t('resource.edit') : t('resource.add')}>
      <ResourceForm spaceId={spaceId} initial={initial} failure={failure} onSubmit={onSubmit} onDone={() => onOpenChange(false)} />
    </ProjectDialog>
  );
}

/**
 * 资源表单本体（类型、地址 / 文件夹 / 主机目录、名称、模式说明 + 取消 / 保存）：弹窗里用，新建项目时直接嵌在对话框里
 * （那里按钮叫「移除此资源 / 完成」，和对话框底部的「取消 / 创建」分开；不点「完成」，填好的资源也随「创建」一起提交，
 * 所以用 onDraft 把当前填的资源和「地址格式不对」实时交给对话框）。
 */
export function ResourceForm({
  spaceId,
  initial,
  failure,
  onSubmit,
  onDone,
  cancelLabel,
  submitLabel,
  onDraft,
}: {
  spaceId: string;
  initial?: TeamProjectResource;
  failure?: TeamRun;
  onSubmit: (input: ResourceInput) => Promise<void>;
  /** 取消或保存成功后 */
  onDone: () => void;
  cancelLabel?: string;
  submitLabel?: string;
  /** 每次填写变化：当前能提交的资源（没填完是 null）、Git 地址格式是否不对 */
  onDraft?: (input: ResourceInput | null, invalid: boolean) => void;
}) {
  const { t } = useTranslation('teamProjects');
  const ref = initial?.ref;
  const [choice, setChoice] = useState<Choice>(initialChoice(initial));
  const [gitUrl, setGitUrl] = useState(str(ref, 'git_url'));
  const [gitRef, setGitRef] = useState(str(ref, 'ref'));
  const [blob, setBlob] = useState<{ id: string; name: string } | null>(
    str(ref, 'blob_id') ? { id: str(ref, 'blob_id'), name: initial?.label ?? '' } : null,
  );
  const [hostId, setHostId] = useState(str(ref, 'host_id'));
  const [dir, setDir] = useState(str(ref, 'dir'));
  const [label, setLabel] = useState(initial?.label ?? '');
  const [hosts, setHosts] = useState<HostCandidate[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (choice === 'ssh') void loadHostCandidates(spaceId).then(setHosts);
  }, [choice, spaceId]);

  const pickFolder = async () => {
    setError('');
    const picked = await window.electronAPI.showOpenDirectoryDialog();
    if (picked.canceled || !picked.path) return;
    setBusy(true);
    try {
      const uploaded = (await window.electronAPI.team.uploadFolder(spaceId, picked.path)) as { id: string; filename: string };
      const name = picked.path.split(/[\\/]/).filter(Boolean).pop() ?? uploaded.filename;
      setBlob({ id: uploaded.id, name });
      if (!label) setLabel(name);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const urlProblem = choice === 'git' ? gitUrlProblem(gitUrl) : '';
  const input = useMemo((): ResourceInput | null => {
    const base = { label: label.trim() || undefined };
    if (choice === 'git')
      return gitUrl.trim() && !urlProblem
        ? { ...base, kind: 'awb', ref: { source: 'git', git_url: gitUrl.trim(), ...(gitRef.trim() ? { ref: gitRef.trim() } : {}) } }
        : null;
    if (choice === 'upload') return blob ? { ...base, kind: 'awb', ref: { source: 'upload', blob_id: blob.id } } : null;
    if (choice === 'empty') return { ...base, kind: 'awb', ref: { source: 'empty' } };
    const host = hosts.find((h) => h.id === hostId.trim());
    return hostId.trim() && dir.trim()
      ? { ...base, kind: 'ssh', ref: { host_id: hostId.trim(), dir: dir.trim(), ...(host ? { host_label: host.label } : {}) } }
      : null;
  }, [choice, gitUrl, gitRef, urlProblem, blob, hostId, dir, label, hosts]);
  useEffect(() => onDraft?.(input, !!urlProblem), [input, urlProblem]); // eslint-disable-line react-hooks/exhaustive-deps

  // 拉取失败过：Git 标地址；SSH 解析不了主机标主机，否则标目录。改了那个字段就不再标
  const problemField = !failure ? null : initial?.kind === 'ssh' ? (/could not resolve host/i.test(failure.error ?? '') ? 'host' : 'dir') : 'gitUrl';
  const untouched = { gitUrl: gitUrl === str(ref, 'git_url'), host: hostId === str(ref, 'host_id'), dir: dir === str(ref, 'dir') };
  const problem = (field: 'gitUrl' | 'host' | 'dir') =>
    problemField === field && untouched[field] && choice === initialChoice(initial)
      ? t('resource.lastFailure', { reason: runErrorDetail(failure?.error, t) })
      : '';

  const submit = async () => {
    if (!input) return;
    setBusy(true);
    setError('');
    try {
      await onSubmit(input);
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  // 回车提交（输入法选字的回车、Ctrl/⌘+Enter 不算：后者留给外层对话框的「创建」）
  const enterSubmits = {
    onKeyDown: (e: KeyboardEvent<HTMLInputElement>) => {
      if (e.key !== 'Enter' || e.nativeEvent.isComposing || e.metaKey || e.ctrlKey || !input || busy) return;
      e.preventDefault();
      void submit();
    },
  };
  /** 地址是 `…/tree/分支` 就拆成地址 + ref，拆了返回 true */
  const splitGitUrl = (raw: string) => {
    const split = splitGitUrlRef(raw);
    if (!split.ref) return false;
    setGitUrl(split.url);
    setGitRef(split.ref);
    return true;
  };
  const gitUrlKeys = {
    // 敲完直接回车：先拆开，让用户看一眼地址和 ref 再回车保存
    onKeyDown: (e: KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Enter' && !e.nativeEvent.isComposing && splitGitUrl(gitUrl)) return e.preventDefault();
      enterSubmits.onKeyDown(e);
    },
    onPaste: (e: ClipboardEvent<HTMLInputElement>) => {
      if (splitGitUrl(e.clipboardData.getData('text'))) e.preventDefault();
    },
    onBlur: () => void splitGitUrl(gitUrl),
  };

  const choices: Choice[] = ['git', 'upload', 'empty', 'ssh'];
  // 编辑时在 AWB / SSH 之间换：保存会用新资源替换原来的
  const replacing = !!initial && (choice === 'ssh') !== (initial.kind === 'ssh');

  return (
    <>
      <div className="mb-3">
        <SegmentedControl<Choice>
          value={choice}
          onValueChange={setChoice}
          options={choices.map((c) => ({ value: c, label: t(`resource.choice.${c}`) }))}
          fullWidth
          aria-label={t('resource.type')}
        />
        {replacing && <p className="mt-1.5 text-xs text-[var(--text-secondary)]">{t('resource.replaceHint')}</p>}
      </div>

      {choice === 'git' && (
        <>
          <Field
            label={t('resource.gitUrl')}
            hint={t('resource.gitHint')}
            error={urlProblem ? t(`resource.urlProblem.${urlProblem}`) : problem('gitUrl')}
          >
            <Input
              value={gitUrl}
              onChange={setGitUrl}
              {...gitUrlKeys}
              size="md"
              placeholder="https://gitlab.example.com/team/app.git"
              ariaLabel={t('resource.gitUrl')}
              error={!!urlProblem || !!problem('gitUrl')}
            />
          </Field>
          <Field label={t('resource.gitRef')}>
            <Input value={gitRef} onChange={setGitRef} {...enterSubmits} size="md" placeholder="main" ariaLabel={t('resource.gitRef')} />
          </Field>
        </>
      )}

      {choice === 'upload' && (
        // 不用 Field：<label> 包住按钮会把整段说明变成按钮的名字，点说明文字也会弹选择框
        <div role="group" aria-label={t('resource.folder')} className="mb-3">
          <span className="mb-1 block text-xs text-muted-foreground">{t('resource.folder')}</span>
          <div className="flex items-center gap-2">
            <Button variant="secondary" size="sm" loading={busy} onClick={() => void pickFolder()}>
              {t('resource.pickFolder')}
            </Button>
            {blob && <span className="truncate text-sm">{blob.name || blob.id}</span>}
          </div>
          <span className="mt-1 block text-xs text-muted-foreground">{t('resource.uploadHint')}</span>
        </div>
      )}

      {choice === 'empty' && <p className="mb-3 text-sm text-muted-foreground">{t('resource.emptyHint')}</p>}

      {choice === 'ssh' && (
        <>
          <Field label={t('resource.host')} hint={t('resource.hostHint')} error={problem('host')}>
            <Input
              value={hostId}
              onChange={setHostId}
              {...enterSubmits}
              size="md"
              mono
              ariaLabel={t('resource.host')}
              list="team-project-ssh-hosts"
              error={!!problem('host')}
            />
            <datalist id="team-project-ssh-hosts">
              {hosts.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.label}
                </option>
              ))}
            </datalist>
          </Field>
          <Field label={t('resource.dir')} hint={t('resource.dirHint')} error={problem('dir')}>
            <Input value={dir} onChange={setDir} {...enterSubmits} size="md" mono placeholder="/data/project" ariaLabel={t('resource.dir')} error={!!problem('dir')} />
          </Field>
        </>
      )}

      <Field label={t('resource.label')}>
        <Input value={label} onChange={setLabel} {...enterSubmits} size="md" ariaLabel={t('resource.label')} />
      </Field>

      {input && <ModeBadge input={input} withHint />}
      {error && <p className="mt-2 text-sm text-[var(--error-fg)]">{error}</p>}
      <div className="mt-4 flex justify-end gap-2">
        <Button variant="secondary" size="sm" onClick={onDone}>
          {cancelLabel ?? t('action.cancel')}
        </Button>
        <Button variant="primary" size="sm" disabled={!input || busy} loading={busy} onClick={() => void submit()}>
          {submitLabel ?? t('action.save')}
        </Button>
      </div>
    </>
  );
}

/** 模式徽标：Git = 并行，其余 = 原地。 */
export function ModeBadge({ input, withHint = false }: { input: ResourceInput; withHint?: boolean }) {
  const { t } = useTranslation('teamProjects');
  const mode = resourceMode(input);
  const badge = (
    <span
      className="inline-flex shrink-0 items-center rounded-full border border-[var(--border-default)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)]"
      title={t(`mode.${mode}Hint`)}
      data-testid="resource-mode"
    >
      {t(`mode.${mode}`)}
    </span>
  );
  if (!withHint) return badge;
  return (
    <div className="mt-1">
      {badge}
      <p className="mt-1 text-xs text-[var(--text-secondary)]">{t(`mode.${mode}Hint`)}</p>
    </div>
  );
}

/** 资源的类型名和完整地址：Git 地址+ref、上传的文件夹名、空目录、SSH 主机:目录。 */
export function resourceSummary(res: ResourceInput, t: (key: string) => string): { kind: string; detail: string } {
  const ref = res.ref as Record<string, string>;
  if (res.kind === 'ssh') return { kind: t('resource.kind.ssh'), detail: `${ref.host_label || ref.host_id}:${ref.dir}` };
  if (ref.source === 'git') return { kind: t('resource.kind.git'), detail: ref.ref ? `${ref.git_url} @ ${ref.ref}` : ref.git_url };
  if (ref.source === 'upload') return { kind: t('resource.kind.upload'), detail: res.label || ref.blob_id };
  return { kind: t('resource.kind.empty'), detail: res.label || '' };
}
