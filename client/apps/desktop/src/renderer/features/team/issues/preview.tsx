/**
 * 应用内预览的两块底座：
 *
 * - `PreviewDialog`：附件预览、```html 全屏共用的大弹窗（标题 + 右上角按钮 + ×）。
 * - `HtmlFrame`：团队空间里的 HTML 在隔离页里跑（照 Multica code-block-iframe：sandbox="allow-scripts"，不给 same-origin）。
 *   主窗口 CSP 不许内联脚本，srcdoc iframe 会继承它，所以 HTML 交给 main 用 `cindy-mcp-app:` 协议托管、带它自己的 CSP
 *   （见 main/team/ipc.ts HTML_PREVIEW_CSP）。`autoHeight` 时在作者的 HTML 前插一小段脚本，把内容高度 postMessage 回来（照 Multica
 *   html-block-document 的高度桥），iframe 跟着内容长高。
 * - `ReloadButton`：预览框和全屏标题栏上的「重新加载」（照 Multica #9436）。调用方给 `HtmlFrame` 换 `key` 让它重新挂载：
 *   HTML 重新托管、高度重新量，脚本跑坏或切了深浅色之后点一下就重画。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { RotateCw, X } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { cn } from '@/lib/utils';

import { TeamTip } from '../components/TeamTip';
import { teamApi } from '../api';
import { DIALOG_ICON_BUTTON } from './DialogHeader';

export function PreviewDialog({
  title,
  actions,
  onClose,
  children,
}: {
  title: string;
  /** × 左边的按钮（切源码、用系统程序打开…） */
  actions?: ReactNode;
  onClose: () => void;
  children: ReactNode;
}) {
  const { t } = useTranslation('teamIssues');
  return (
    <Dialog.Root open onOpenChange={(open) => !open && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          aria-describedby={undefined}
          className="modal-panel fixed inset-0 z-[10000] m-auto flex h-[85vh] w-[1100px] max-w-[calc(100vw-32px)] flex-col overflow-hidden"
          style={WINDOW_NO_DRAG_STYLE}
          data-team-preview
        >
          <header className="flex shrink-0 items-center gap-2 border-b border-[var(--border-default)] py-2 pl-5 pr-3">
            <Dialog.Title className="min-w-0 flex-1 truncate text-sm font-medium text-[var(--msg-assistant-text)]" title={title}>
              {title}
            </Dialog.Title>
            {actions}
            <Dialog.Close asChild>
              <button type="button" aria-label={t('action.close')} className={DIALOG_ICON_BUTTON}>
                <X size={16} />
              </button>
            </Dialog.Close>
          </header>
          <div className="min-h-0 flex-1 overflow-auto">{children}</div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function ReloadButton({ onReload, className, disabled = false }: { onReload: () => void; className: string; disabled?: boolean }) {
  const { t } = useTranslation('teamIssues');
  return (
    <TeamTip text={t('htmlBlock.reload')}>
      <button type="button" className={className} aria-label={t('htmlBlock.reload')} disabled={disabled} onClick={onReload}>
        <RotateCw className="h-3.5 w-3.5" />
      </button>
    </TeamTip>
  );
}

/** 消息里标记高度消息的键；不带它的 postMessage 一律不理 */
const HEIGHT_KEY = '__beatriceHtmlBlock';
/** 内联预览的最矮 / 最高（照 Multica DYNAMIC_BLOCK_MIN_BODY_PX / COLLAPSE_AT_PX）；再高就在框里滚动 */
export const HTML_BLOCK_MIN_PX = 120;
export const HTML_BLOCK_MAX_PX = 480;

// 量 body 里的内容而不是文档盒子：`min-height: 100vh` 的 body 会把框的高度原样报回来、越长越高（Multica 同一个坑）
const HEIGHT_BRIDGE = `<script>(function(){var K=${JSON.stringify(HEIGHT_KEY)},last=-1;function px(v){return parseFloat(v)||0}function measure(){var b=document.body;if(!b)return;var r=document.createRange();r.selectNodeContents(b);var rr=r.getBoundingClientRect(),bottom=(rr.width||rr.height)?rr.bottom:0;for(var i=0;i<b.children.length;i++){var k=b.children[i],s=getComputedStyle(k);if(s.display==='none'||s.position==='fixed')continue;var kr=k.getBoundingClientRect();if(kr.width||kr.height)bottom=Math.max(bottom,kr.bottom+px(s.marginBottom))}var bs=getComputedStyle(b),h=bottom?Math.ceil(bottom+(window.scrollY||0)+px(bs.paddingBottom)+px(bs.marginBottom)):0;if(h!==last){last=h;var m={height:h};m[K]=1;parent.postMessage(m,'*')}}function watch(){measure();if(typeof ResizeObserver==='function'){var o=new ResizeObserver(measure);o.observe(document.documentElement);if(document.body)o.observe(document.body)}}if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',watch);else watch();window.addEventListener('load',measure)})();</script>`;

/** 高度桥插在作者 HTML 前面（开头的 doctype 必须留在最前） */
export function withHeightBridge(html: string): string {
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html)?.[0];
  return doctype ? doctype + HEIGHT_BRIDGE + html.slice(doctype.length) : HEIGHT_BRIDGE + html;
}

// 在隔离页内替换片段。响应作者已处理的点击，或非当前页链接时，交给浏览器。
const FRAGMENT_NAVIGATION = `<script>
window.addEventListener('click', (event) => {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const link = event.target instanceof Element ? event.target.closest('a[href^="#"]') : null;
  if (!link || link.hasAttribute('download') || (link.target && link.target.toLowerCase() !== '_self')) return;
  const fragment = link.getAttribute('href');
  let id;
  try { id = decodeURIComponent(fragment.slice(1)); } catch { return; }
  if (!id) return;
  const destination = document.getElementById(id) ||
    Array.from(document.getElementsByName(id)).find((element) => element.tagName === 'A');
  if (!destination) return;
  event.preventDefault();
  if (location.hash !== fragment) location.replace(location.href.split('#')[0] + fragment);
  destination.scrollIntoView({ block: 'start' });
});
</script>`;

/** 隔离页报回来的高度；不是我们的消息返回 null，数值夹在 0 ~ 10000 */
export function readHeightMessage(data: unknown): number | null {
  if (typeof data !== 'object' || data === null) return null;
  const m = data as Record<string, unknown>;
  if (m[HEIGHT_KEY] !== 1 || typeof m.height !== 'number' || !Number.isFinite(m.height)) return null;
  return Math.min(Math.max(Math.ceil(m.height), 0), 10_000);
}

export function HtmlFrame({ html, title, autoHeight = false, className }: { html: string; title: string; autoHeight?: boolean; className?: string }) {
  const { t } = useTranslation('teamIssues');
  const frame = useRef<HTMLIFrameElement>(null);
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [height, setHeight] = useState<number | null>(null);

  useEffect(() => {
    let url: string | null = null;
    let gone = false;
    setSrc(null);
    setFailed(false);
    setHeight(null);
    const source = autoHeight ? withHeightBridge(html) : html;
    teamApi.mountHtml(source + FRAGMENT_NAVIGATION).then(
      (u) => {
        if (gone) void teamApi.unmountHtml(u);
        else setSrc((url = u));
      },
      () => !gone && setFailed(true),
    );
    return () => {
      gone = true;
      if (url) void teamApi.unmountHtml(url);
    };
  }, [html, autoHeight]);

  useEffect(() => {
    if (!autoHeight) return;
    const onMessage = (e: MessageEvent) => {
      // 每个块共用 window，只认自己这个框发来的
      if (!frame.current || e.source !== frame.current.contentWindow) return;
      const h = readHeightMessage(e.data);
      if (h !== null) setHeight(h);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [autoHeight]);

  const style = autoHeight ? { height: Math.min(Math.max(height ?? 0, HTML_BLOCK_MIN_PX), HTML_BLOCK_MAX_PX) } : undefined;
  if (failed) {
    return (
      <div className="flex items-center justify-center p-4 text-xs text-[var(--text-tertiary)]" style={style}>
        {t('htmlBlock.failed')}
      </div>
    );
  }
  if (!src) return <div className={cn('w-full', !autoHeight && 'h-full')} style={style} />;
  return (
    <iframe
      ref={frame}
      src={src}
      // 不加 allow-same-origin：两个一起给等于没有沙箱（照 Multica code-block-iframe）
      sandbox="allow-scripts"
      title={title}
      className={cn('block w-full border-0 bg-transparent', !autoHeight && 'h-full', className)}
      style={style}
    />
  );
}
