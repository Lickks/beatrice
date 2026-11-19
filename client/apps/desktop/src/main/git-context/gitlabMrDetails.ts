import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { PullRequestLink } from '../../shared/pullRequestLink.js';
import type { PrStatusKind, PrStatusResult } from './prStatusService.js';

const run = promisify(execFile);
const hostEnvironment = new Set([
  'path', 'home', 'userprofile', 'appdata', 'localappdata', 'systemroot', 'windir', 'tmp', 'temp',
  'xdg_config_home', 'https_proxy', 'http_proxy', 'no_proxy',
]);

export async function getGitLabMrDetails(link: PullRequestLink): Promise<PrStatusResult> {
  const base = { owner: link.owner, repo: link.repo, prNumber: link.prNumber };
  try {
    const project = encodeURIComponent(`${link.owner}/${link.repo}`);
    // glab uses its own host-scoped login. A generic environment token must
    // never be forwarded to a host supplied by a chat link.
    const env = Object.fromEntries(Object.entries(process.env)
      .filter(([key]) => hostEnvironment.has(key.toLowerCase())));
    const { stdout } = await run('glab', [
      'api', `projects/${project}/merge_requests/${link.prNumber}`, `--hostname=${link.host}`,
    ], { env, windowsHide: true, timeout: 8_000, maxBuffer: 256 * 1024 });
    const item = JSON.parse(stdout) as {
      title?: unknown; state?: unknown; draft?: unknown; work_in_progress?: unknown; source_branch?: unknown;
    };
    const status: PrStatusKind | undefined = item.state === 'merged' || item.state === 'closed'
      ? item.state
      : item.state === 'opened' ? (item.draft === true || item.work_in_progress === true ? 'draft' : 'open') : undefined;
    if (!status || typeof item.title !== 'string') return { ok: false, ...base, reason: 'fetch-failed' };
    return {
      ok: true, ...base, status, title: item.title.slice(0, 240), htmlUrl: link.url,
      branch: typeof item.source_branch === 'string' ? item.source_branch : '', unresolvedCount: null,
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return { ok: false, ...base, reason: code === 'ENOENT' ? 'no-token' : 'fetch-failed' };
  }
}
