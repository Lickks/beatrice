// 引擎与升级页的纯函数：字节、版本比较、阶段与失败文案、节点镜像上传。
import type { EngineUpdateEntry, NodeStatus } from "../../api";
import { enumLabel } from "../../labels";
import type { Tone } from "../../ui";

/** 字节：1024 进制；GB 及以上且小于 10 保留一位小数，其余取整。 */
export function fmtBytes(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n) || n < 0) return "不可用";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  if (i >= 3 && v < 10) return `${v.toFixed(1)} ${units[i]}`;
  return `${Math.round(v)} ${units[i]}`;
}

/** 版本比较（主 / 次 / 补丁）。无法解析时退回字符串比较；未知返回 null。 */
export function cmpVersion(a: string | null | undefined, b: string | null | undefined): -1 | 0 | 1 | null {
  if (!a || !b) return null;
  const pa = /(\d+)\.(\d+)\.(\d+)/.exec(a);
  const pb = /(\d+)\.(\d+)\.(\d+)/.exec(b);
  if (pa && pb) {
    for (let i = 1; i <= 3; i += 1) {
      const d = Number(pa[i]) - Number(pb[i]);
      if (d !== 0) return d < 0 ? -1 : 1;
    }
    return 0;
  }
  return a === b ? 0 : a < b ? -1 : 1;
}

/** 节点状态（spec-A 6.6）。 */
export function nodeStatusMark(status: NodeStatus | string | null | undefined): { tone: Tone; text: string } {
  if (status === "online" || status === "healthy" || status === "ready") return { tone: "ok", text: "在线" };
  if (status === "degraded") return { tone: "warn", text: "状态异常" };
  if (status === "offline") return { tone: "bad", text: "离线" };
  return { tone: "off", text: enumLabel(status) };
}

// 引擎更新条目的 stage（进行中时的细分阶段）；取值见 contract「引擎更新、镜像升级、认证的真实取值」。
const STAGE_TEXT: Record<string, string> = {
  queued: "排队中",
  resolving: "查询版本信息",
  downloading: "下载中",
  installing: "安装依赖中",
  extracting: "解压中",
  verifying: "校验版本",
  native_updating: "更新原生组件",
  takeover: "切换版本中",
  done: "完成",
};

// state 为这三个时视为进行中（服务端判定口径，有进行中时更新入口置灰）。
const ACTIVE_STATES = ["pending", "downloading", "takeover"];
const STATE_TEXT: Record<string, string> = {
  pending: "等待节点领取",
  downloading: "下载中",
  takeover: "切换版本中",
};

/** 进行中的阶段文字：有 stage 用 stage，否则用 state。 */
export function stageText(stage: string | undefined, state?: string): string {
  return (stage && STAGE_TEXT[stage]) || (state && STATE_TEXT[state]) || "处理中";
}

/** 条目进行中：state ∈ pending / downloading / takeover。 */
export function isEntryActive(e: EngineUpdateEntry | undefined): boolean {
  return !!e && !!e.state && ACTIVE_STATES.includes(e.state);
}

/** 条目失败：state 为 failed（error 写原因，超时也是 failed）。 */
export function isEntryFailed(e: EngineUpdateEntry | undefined): boolean {
  return e?.state === "failed";
}

const ERROR_TEXT: Record<string, string> = {
  resolve_failed: "节点访问 npm 源失败。检查节点网络，或在节点环境变量里配置内网镜像 AWB_ENGINE_NPM_REGISTRY。",
  download_failed: "下载失败。检查节点到 npm 源的网络。",
  download_timeout: "下载太慢，超过 10 分钟。检查节点到 npm 源的网络，或配置内网镜像 AWB_ENGINE_NPM_REGISTRY。",
  integrity_failed: "下载内容校验不通过，已丢弃。",
  install_timeout: "安装依赖超过 10 分钟。检查节点能否访问 npm 源。",
  install_failed: "安装依赖失败。检查节点能否访问 npm 源。",
  verify_failed: "装好后版本校验没通过，已保留原版本。",
  takeover_failed: "停止旧进程失败，已保留原版本。",
  activate_failed: "切换版本失败，已回到原版本。",
  engine_binary_overridden: "这台节点用 AWB_CLAUDE_BIN / AWB_CODEX_BIN 指定了引擎路径，由节点管理员手工管理，不能在这里更新。",
};

/** 失败原因：error 是错误码且有对应说明就用说明，否则显示原始错误。 */
export function errorText(raw: string | null | undefined): string {
  if (raw && ERROR_TEXT[raw]) return ERROR_TEXT[raw];
  return raw || "更新失败";
}

export function fmtElapsed(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  return s >= 60 ? `${Math.floor(s / 60)} 分 ${s % 60} 秒` : `${s} 秒`;
}

/** 从一组文件里配对 beatrice-execution-node-<版本>.tar 与同名 .sig。 */
export function pairImageFiles(
  files: File[],
): { ok: true; version: string; tar: File; sig: File } | { ok: false; message: string } {
  const need = "请同时选中发布包 images/ 下的 beatrice-execution-node-<版本>.tar 和同名 .sig 签名文件";
  const tars = files.filter((f) => /^beatrice-execution-node-.+\.tar$/.test(f.name));
  const sigs = files.filter((f) => f.name.endsWith(".sig"));
  if (tars.length !== 1 || sigs.length !== 1) return { ok: false, message: need };
  const tar = tars[0];
  const version = tar.name.replace(/^beatrice-execution-node-/, "").replace(/\.tar$/, "");
  const sig = sigs[0];
  if (sig.name !== `${tar.name}.sig` && sig.name !== `beatrice-execution-node-${version}.sig`) {
    return { ok: false, message: need };
  }
  return { ok: true, version, tar, sig };
}

/** PUT /admin/node-images/<版本>：请求体是 .tar 本身，头带同名 .sig 内容。XHR 显示进度。 */
export function uploadNodeImage(
  token: string,
  version: string,
  tar: File,
  sigText: string,
  onProgress: (pct: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", `/admin/node-images/${encodeURIComponent(version)}`);
    xhr.setRequestHeader("Authorization", `Bearer ${token}`);
    xhr.setRequestHeader("X-Release-Signature", sigText.trim());
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) return resolve();
      let reason = xhr.statusText;
      try {
        const body = JSON.parse(xhr.responseText) as { detail?: { error?: unknown }; error?: unknown };
        const r = body?.detail?.error ?? body?.error;
        if (typeof r === "string" && r) reason = r;
      } catch {
        /* 非 JSON 响应，用 statusText */
      }
      reject(new Error(reason));
    };
    xhr.onerror = () => reject(new Error("NETWORK"));
    xhr.send(tar);
  });
}
