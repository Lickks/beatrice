import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { NodeUsageSection } from './NodeUsageSection';
import { nodeUsageRequest } from './nodeUsageModel';

export function NodeUsageScope({ children }: { children: React.ReactNode }) {
  const { t } = useTranslation();
  const [allowed, setAllowed] = useState(false);
  const [scope, setScope] = useState<'personal' | 'node'>('personal');
  const [epoch, setEpoch] = useState(0);
  const seq = useRef(0);
  useEffect(() => {
    let live = true;
    const check = () => {
      const n = ++seq.current;
      setAllowed(false);
      setScope('personal');
      void nodeUsageRequest<{ allowed: boolean }>({ view: 'access' }).then(
        (r) => {
          if (live && n === seq.current) setAllowed(r.allowed);
        },
        () => {},
      );
    };
    let owner = '';
    const snapshot = (snap: {
      configured: boolean;
      user: string | null;
      nodeId: string | null;
      controlPlaneUrl: string;
    }) => {
      const next = JSON.stringify([snap.configured, snap.user, snap.nodeId, snap.controlPlaneUrl]);
      if (owner === next) return;
      if (owner) setEpoch((x) => x + 1);
      owner = next;
      check();
    };
    const api = window.electronAPI?.awb;
    void api
      ?.get()
      .then((snap) => {
        if (live) snapshot(snap);
      })
      .catch(() => {});
    const off = api?.onChanged?.(snapshot);
    return () => {
      live = false;
      seq.current++;
      off?.();
    };
  }, []);
  return (
    <>
      {allowed && (
        <div role="tablist" aria-label={t('nodeUsage.scope')} className="mb-4 flex gap-2">
          {(['personal', 'node'] as const).map((value) => (
            <button
              key={value}
              role="tab"
              aria-selected={scope === value}
              className="rounded-lg px-3 py-2 text-13 text-[var(--text-secondary)] aria-selected:bg-[var(--surface-chip)] aria-selected:font-medium aria-selected:text-[var(--text-primary)]"
              onClick={() => setScope(value)}
            >
              {t(`nodeUsage.${value}`)}
            </button>
          ))}
        </div>
      )}
      {scope === 'node' && allowed ? (
        <NodeUsageSection
          key={epoch}
          onDenied={() => {
            setAllowed(false);
            setScope('personal');
          }}
        />
      ) : (
        <React.Fragment key={epoch}>{children}</React.Fragment>
      )}
    </>
  );
}
