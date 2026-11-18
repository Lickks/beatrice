import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  McpAppController,
  mcpAppFailureKey,
  type AppRpc,
  type AppInvoker,
} from '@cindy/maker-shared/mcp-app-controller';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';

function hostContext(locale: string, element: HTMLElement): Record<string, unknown> {
  const style = getComputedStyle(document.documentElement);
  const variable = (name: string) => style.getPropertyValue(name).trim();
  return {
    theme: document.documentElement.classList.contains('dark') ? 'dark' : 'light',
    locale,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    platform: 'desktop',
    userAgent: 'Beatrice',
    deviceCapabilities: {
      touch: navigator.maxTouchPoints > 0,
      hover: matchMedia('(hover: hover)').matches,
    },
    containerDimensions: { width: Math.round(element.clientWidth), maxHeight: 1_200 },
    styles: {
      variables: {
        '--color-background-primary': variable('--surface'),
        '--color-background-secondary': variable('--surface-elevated'),
        '--color-background-tertiary': variable('--surface-hover'),
        '--color-text-primary': variable('--text-primary'),
        '--color-text-secondary': variable('--text-secondary'),
        '--color-text-tertiary': variable('--text-tertiary'),
        '--color-border-primary': variable('--border-default'),
        '--color-border-secondary': variable('--border-subtle'),
        '--color-text-danger': variable('--error-fg'),
        '--color-text-warning': variable('--warning-fg'),
        '--font-sans': variable('--font-sans') || style.fontFamily,
        '--font-mono': variable('--font-mono'),
        '--border-radius-md': '8px',
      },
    },
  };
}

interface McpAppCardProps {
  sessionId: string;
  clientId: string;
  title: string;
  fallbackText?: string;
}

/** Untrusted HTML always sits across an origin boundary, without Beatrice's preload. */
export function McpAppCard({ sessionId, clientId, title, fallbackText }: McpAppCardProps) {
  const { t, i18n } = useTranslation();
  const appTitle = title || t('mcpApps.appName');
  const card = useRef<HTMLDialogElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const controllerRef = useRef<McpAppController | undefined>(undefined);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<ReturnType<typeof mcpAppFailureKey>>();
  const [loading, setLoading] = useState(true);
  const [height, setHeight] = useState(320);
  const [mode, setMode] = useState('inline');
  const [border, setBorder] = useState(true);
  const [visible, setVisible] = useState(false);
  const [mounted, setMounted] = useState(false);
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const localeRef = useRef(locale);
  localeRef.current = locale;

  useEffect(() => {
    // A failed View collapses; observe the card so its retry stays visible.
    const element = card.current;
    if (!element) return;
    let intersecting = false;
    const update = () => setVisible(intersecting && document.visibilityState !== 'hidden');
    const observer = new IntersectionObserver(([entry]) => {
      intersecting = entry.isIntersecting;
      update();
    });
    observer.observe(element);
    document.addEventListener('visibilitychange', update);
    return () => {
      observer.disconnect();
      document.removeEventListener('visibilitychange', update);
    };
  }, []);

  useEffect(() => {
    if (visible || mode === 'fullscreen') {
      setMounted(true);
      return;
    }
    const unload = window.setTimeout(() => setMounted(false), 2_000);
    return () => window.clearTimeout(unload);
  }, [visible, mode]);

  useEffect(() => {
    const element = root.current;
    if (!element || !mounted) return;
    let disposed = false;
    let frame: HTMLIFrameElement | undefined;
    let localViewId: string | undefined;
    const invoke: AppInvoker = (id, input) => window.electronAPI.maker.mcpApps(id, input);
    const post = (message: AppRpc) => frame?.contentWindow?.postMessage(message, '*');
    const fail = (error: unknown) => {
      if (!disposed) {
        setLoading(false);
        setError(mcpAppFailureKey(error));
        frame?.remove();
        setMode('inline');
      }
    };
    const controller = new McpAppController(
      invoke,
      sessionId,
      clientId,
      post,
      (message) => {
        if (disposed) return;
        if (message.method === 'ui/notifications/initialized') setLoading(false);
        if (message.method === 'ui/notifications/sandbox-escape') setMode('inline');
        if (message.method === 'ui/notifications/size-changed') {
          const value = message.params?.height;
          if (typeof value === 'number' && Number.isFinite(value))
            setHeight(Math.max(80, Math.min(1_200, Math.ceil(value))));
        }
        if (message.method === 'ui/notifications/host-context-changed') {
          const mode = message.params?.displayMode;
          if (mode === 'inline' || mode === 'fullscreen') setMode(mode);
        }
      },
      fail,
    );
    controllerRef.current = controller;
    setLoading(true);
    setError(undefined);
    setMode('inline');
    const receive = (event: MessageEvent) => {
      if (!frame || event.source !== frame.contentWindow) return;
      const message = event.data as AppRpc;
      if (message?.method === 'ui/notifications/sandbox-proxy-ready') {
        controller.sandboxReady(`cindy-mcp-app://${localViewId}-view/resource`);
      } else controller.receive(message);
    };
    window.addEventListener('message', receive);
    void controller
      .open(hostContext(localeRef.current, element))
      .then(async (document) => {
        if (!document || disposed) return;
        localViewId = document.viewId;
        setBorder(document.prefersBorder);
        frame = window.document.createElement('iframe');
        frame.title = appTitle;
        frame.setAttribute('sandbox', 'allow-scripts allow-same-origin');
        frame.setAttribute(
          'allow',
          "camera 'none'; microphone 'none'; geolocation 'none'; clipboard-write 'none'",
        );
        frame.style.cssText = 'width:100%;height:100%;display:block;border:0';
        frame.src = `cindy-mcp-app://${localViewId}/sandbox`;
        element.appendChild(frame);
      })
      .catch((error) => {
        fail(error);
        void controller.close().catch(() => {});
      });
    const update = () => {
      void controller.context(hostContext(localeRef.current, element)).catch(() => {});
    };
    const themeObserver = new MutationObserver(update);
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style'],
    });
    const sizeObserver = new ResizeObserver(update);
    sizeObserver.observe(element);
    return () => {
      disposed = true;
      controllerRef.current = undefined;
      // Notify before hiding the frame; close() retains the View until the
      // teardown response arrives or the bounded wait expires.
      controller.prepareNativeClose();
      themeObserver.disconnect();
      sizeObserver.disconnect();
      // Atomic move preserves the Chromium frame during its bounded teardown handshake.
      if (frame) {
        frame.style.cssText =
          'position:fixed;width:1px;height:1px;visibility:hidden;pointer-events:none';
        const body = document.body as HTMLElement & {
          moveBefore?: (node: Node, child: Node | null) => void;
        };
        if (body.moveBefore) body.moveBefore(frame, null);
        else controller.prepareNativeClose();
      }
      void controller
        .close()
        .catch(() => {})
        .finally(() => {
          frame?.remove();
          window.removeEventListener('message', receive);
        });
    };
  }, [sessionId, clientId, attempt, appTitle, mounted]);

  useEffect(() => {
    const syncContext = () => {
      if (root.current)
        void controllerRef.current?.context(hostContext(locale, root.current)).catch(() => {});
    };
    syncContext();
    const theme = new MutationObserver(syncContext);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
    return () => theme.disconnect();
  }, [locale]);

  const switchMode = (next: 'inline' | 'fullscreen') => {
    if (next === 'inline') setMode('inline');
    void controllerRef.current?.displayMode(next).catch(() => {});
  };
  useLayoutEffect(() => {
    if (mode !== 'fullscreen') return;
    const dialog = card.current;
    if (!dialog) return;
    const previousFocus = document.activeElement as HTMLElement | null;
    // The same native dialog stays mounted inline and fullscreen. Its modal
    // top layer supplies inert background and cross-frame Tab containment
    // without moving or remounting the live, cross-origin App document.
    dialog.close();
    dialog.showModal();
    dialog.querySelector<HTMLButtonElement>('button[data-exit-fullscreen]')?.focus();
    return () => {
      dialog.close();
      dialog.setAttribute('open', '');
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, [mode]);
  return (
    <dialog
      ref={card}
      open
      className={
        mode === 'fullscreen'
          ? 'fixed inset-4 z-50 m-0 flex h-auto max-h-none w-auto max-w-none flex-col rounded-xl border border-border bg-[var(--surface-elevated)] p-3 text-inherit backdrop:bg-transparent'
          : `static mx-0 my-3 w-full max-w-none overflow-hidden rounded-xl bg-transparent p-0 text-inherit ${border ? 'border border-border' : 'border-0'}`
      }
      role={mode === 'fullscreen' ? 'dialog' : 'region'}
      aria-modal={mode === 'fullscreen' ? true : undefined}
      aria-label={appTitle}
      onCancel={(event) => {
        event.preventDefault();
        switchMode('inline');
      }}
    >
      <div className="flex min-h-8 items-center justify-between gap-2 px-3 text-12 text-[var(--text-secondary)]">
        <span>{title ? t('mcpApps.cardTitle', { title }) : appTitle}</span>
        {loading && visible && <Spinner size={16} />}
        {mode === 'inline' && !loading && !error && (
          <Button variant="secondary" size="sm" onClick={() => switchMode('fullscreen')}>
            {t('mcpApps.openFullscreen')}
          </Button>
        )}
        {mode === 'fullscreen' && (
          <Button
            data-exit-fullscreen
            variant="secondary"
            size="sm"
            onClick={() => {
              switchMode('inline');
            }}
          >
            {t('mcpApps.exitFullscreen')}
          </Button>
        )}
        {error && (
          <Button variant="secondary" size="sm" onClick={() => setAttempt((value) => value + 1)}>
            {t('mcpApps.retry')}
          </Button>
        )}
      </div>
      {error && (
        <p role="alert" className="px-3 pb-3 text-13 text-[var(--text-secondary)]">
          {t(error)}
        </p>
      )}
      {error && fallbackText && (
        <p className="whitespace-pre-wrap break-words px-3 pb-3 text-14 text-[var(--text-primary)]">
          {fallbackText}
        </p>
      )}
      <div
        ref={root}
        style={{
          height: error ? 0 : mode === 'fullscreen' ? undefined : height,
          flex: mode === 'fullscreen' ? 1 : undefined,
          visibility: loading ? 'hidden' : undefined,
        }}
      />
    </dialog>
  );
}
