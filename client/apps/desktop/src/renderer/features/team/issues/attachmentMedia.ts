/**
 * 图片附件的原位缩略图：按 blob_id 缓存对象地址（同一张图在评论、对话、预览之间不重复读、不重复解码）。
 * 本机刚传的图直接用 File 做地址；其余经 `teamApi.readBlob` 读字节。地址整个会话期间不回收（图不多，回收了翻页 / 重开又要重读）。
 */
import { useEffect, useRef, useState } from 'react';

import { teamApi } from '../api';

const urls = new Map<string, Promise<string>>();

/** 刚上传的图：下次要显示时不用再读回来 */
export function rememberLocalBlob(blobId: string, file: Blob): void {
  if (!file.type.startsWith('image/') || urls.has(blobId)) return;
  // 只是省一次读回，拿不到地址不能连累上传本身
  try {
    urls.set(blobId, Promise.resolve(URL.createObjectURL(file)));
  } catch {
    /* 之后按需读回 */
  }
}

export function blobObjectUrl(blobId: string, contentType: string): Promise<string> {
  let url = urls.get(blobId);
  if (!url) {
    url = Promise.resolve().then(() => teamApi.readBlob(blobId)).then((bytes) => URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: contentType || undefined })));
    // 读失败不缓存，下次进视口再试
    url.catch(() => urls.delete(blobId));
    urls.set(blobId, url);
  }
  return url;
}

function probe(url: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
    img.onerror = () => reject(new Error('decode failed'));
    img.src = url;
  });
}

export type Thumb = { state: 'idle' | 'loading' | 'failed' } | { state: 'ready'; url: string; width: number; height: number };

/**
 * 缩略图状态：元素进视口才开始读（长评论串里几十张图不一次全拉）。读不到 / 解不出来是 failed，调用方退回文件卡片。
 * 没有 IntersectionObserver 的环境（jsdom）直接读。
 */
export function useImageThumb(blobId: string, contentType: string, enabled = true): { ref: (el: Element | null) => void; thumb: Thumb } {
  const [visible, setVisible] = useState(false);
  const [thumb, setThumb] = useState<Thumb>({ state: 'idle' });
  const observer = useRef<IntersectionObserver | null>(null);
  const ref = (el: Element | null) => {
    observer.current?.disconnect();
    observer.current = null;
    if (!el) return;
    if (typeof IntersectionObserver === 'undefined') return setVisible(true);
    observer.current = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        setVisible(true);
        observer.current?.disconnect();
      }
    });
    observer.current.observe(el);
  };
  useEffect(() => () => observer.current?.disconnect(), []);
  useEffect(() => {
    if (!visible || !enabled) return;
    let gone = false;
    setThumb({ state: 'loading' });
    blobObjectUrl(blobId, contentType)
      .then(async (url) => ({ url, ...(await probe(url)) }))
      .then(
        (ready) => !gone && setThumb({ state: 'ready', ...ready }),
        () => !gone && setThumb({ state: 'failed' }),
      );
    return () => {
      gone = true;
    };
  }, [blobId, contentType, visible, enabled]);
  return { ref, thumb };
}
