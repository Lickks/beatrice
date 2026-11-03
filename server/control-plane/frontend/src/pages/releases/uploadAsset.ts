// 安装包上传（直连端点，XHR 才能拿到进度与取消）。
import type { Asset } from "./releaseUtil";

export class UploadCancelled extends Error {}

/** 响应里的资产对象：result.asset，兼容 asset / result / 顶层。 */
function assetOf(body: any): Asset {
  return body?.result?.asset ?? body?.asset ?? body?.result ?? body;
}

/** 失败原因：detail.error || detail || error || 状态文字。 */
function reasonOf(body: any, statusText: string): string {
  const d = body?.detail;
  const detailText = d && typeof d === "object" ? d.error : d;
  return detailText || body?.error || statusText || "上传失败";
}

export function uploadClientAsset(opts: {
  token: string;
  version: string;
  platform: string;
  file: File;
  onProgress: (pct: number) => void;
}): { promise: Promise<Asset>; cancel: () => void } {
  const xhr = new XMLHttpRequest();
  const promise = new Promise<Asset>((resolve, reject) => {
    xhr.open("POST", "/admin/client-releases/assets");
    xhr.setRequestHeader("Authorization", `Bearer ${opts.token}`);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) opts.onProgress(Math.round((e.loaded / e.total) * 100));
    };
    xhr.onload = () => {
      let body: any = {};
      try {
        body = JSON.parse(xhr.responseText || "{}");
      } catch {
        body = {};
      }
      if (xhr.status >= 200 && xhr.status < 300) resolve(assetOf(body));
      else reject(new Error(reasonOf(body, xhr.statusText)));
    };
    xhr.onerror = () => reject(new Error("网络错误，上传失败"));
    xhr.onabort = () => reject(new UploadCancelled("已取消上传"));
    const form = new FormData();
    form.append("version", opts.version);
    form.append("platform", opts.platform);
    form.append("file", opts.file, opts.file.name);
    xhr.send(form);
  });
  return { promise, cancel: () => xhr.abort() };
}
