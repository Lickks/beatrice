import { useEffect, useRef, useState, type CSSProperties, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { WindowControls } from '@/components/title-bar/WindowControls';
import { LOGIN_HANDOFF_TIMINGS, useLoginHandoff } from '@/contexts/LoginHandoffContext';
import { createLogger } from '@/lib/logger';
import { endLoginFirstLaunchLightGate, loginFirstLaunchLightActive } from '@/hooks/useTheme';

import { LoginErrorText, LoginInput, LoginLoadingRing, LoginPanel, LoginPrimaryButton, LoginTitleBlock } from './LoginControls';
import { LoginStage } from './LoginStage';
import { DRAG_BAR_HEIGHT, LOADING_RING } from './loginDesignTokens';

const log = createLogger('AwbLoginPage');

function isAuthError(message: string): boolean {
  const normalized = message.toLowerCase();
  return (
    normalized.includes('auth_invalid') ||
    normalized.includes('unauthorized') ||
    normalized.includes('401') ||
    (normalized.includes('token') &&
      (normalized.includes('invalid') || normalized.includes('expired') || normalized.includes('revoked')))
  );
}

export function LoginPage() {
  const { t } = useTranslation();
  const handoff = useLoginHandoff();
  const isMac = window.electronAPI?.platform === 'darwin';
  const [operator, setOperator] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [hasSavedSession, setHasSavedSession] = useState(false);
  const [offline, setOffline] = useState(false);
  const [restoring, setRestoring] = useState(true);
  const restoreAttempted = useRef(false);

  useEffect(() => {
    if (!loginFirstLaunchLightActive()) return;
    return () => endLoginFirstLaunchLightGate();
  }, []);

  const { reportLoginPanelMounted, reportLoginPanelUnmounted, reportPanelBottomReserve } = handoff;
  useEffect(() => {
    reportLoginPanelMounted();
    reportPanelBottomReserve(0);
    return () => {
      reportLoginPanelUnmounted();
      reportPanelBottomReserve(null);
    };
  }, [reportLoginPanelMounted, reportLoginPanelUnmounted, reportPanelBottomReserve]);

  const enterClient = async () => {
    if (!window.electronAPI?.authEnterLocal) throw new Error('Beatrice login bridge unavailable');
    await window.electronAPI.authEnterLocal();
    window.location.hash = '#/';
  };

  const restoreSavedSession = async () => {
    const api = window.electronAPI?.awb;
    if (!api?.get) return;
    const snapshot = await api.get();
    if (!snapshot?.configured || !snapshot.operator) {
      setHasSavedSession(false);
      setOffline(false);
      return;
    }
    setHasSavedSession(true);
    setOperator(snapshot.operator);
    try {
      const result = await api.testConnection();
      if (!result.ok) {
        const message = result.error ?? '';
        if (isAuthError(message)) {
          setError(t('login.awb.sessionExpired', { defaultValue: '登录已失效，请重新输入密码' }));
          return;
        }
        setOffline(true);
      }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      if (isAuthError(message)) {
        setError(t('login.awb.sessionExpired', { defaultValue: '登录已失效，请重新输入密码' }));
        return;
      }
      setOffline(true);
    }
    await enterClient();
  };

  useEffect(() => {
    if (restoreAttempted.current) return;
    restoreAttempted.current = true;
    void restoreSavedSession()
      .catch((cause) => log.warn('saved session restore failed', cause))
      .finally(() => setRestoring(false));
    // Cold-start restore is intentionally one-shot.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const loginErrorMessage = (cause: unknown): string => {
    const raw = cause instanceof Error ? cause.message : String(cause);
    const cleaned = raw.replace(/^\[[A-Z_]+\]\s*/, '');
    const code = cleaned.match(/\(([a-z_]+)\)$/)?.at(1);
    if (code === 'auth_invalid_credentials') {
      return t('login.awb.invalidCredentials', { defaultValue: '账号或密码错误' });
    }
    if (code === 'login_rate_limited') {
      return t('login.awb.rateLimited', { defaultValue: '尝试次数过多，请稍后再试' });
    }
    return cleaned || t('login.errors.fallback');
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const username = operator.trim();
    if (!username || !password || busy) return;
    setError(null);
    setBusy(true);
    try {
      const api = window.electronAPI?.awb;
      if (!api) throw new Error(t('login.awb.bridgeUnavailable', { defaultValue: 'Beatrice 登录桥接不可用' }));
      await api.login(username, password);
      await enterClient();
    } catch (cause) {
      setError(loginErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const panelHidden = !handoff.panelRevealed;
  const groupStyle: CSSProperties = {
    opacity: panelHidden ? 0 : 1,
    transform: panelHidden ? `translateY(${LOGIN_HANDOFF_TIMINGS.panelRisePx}px)` : 'translateY(0px)',
    pointerEvents: panelHidden ? 'none' : undefined,
    transition: handoff.isPlaying
      ? `opacity ${LOGIN_HANDOFF_TIMINGS.panelMs}ms ${LOGIN_HANDOFF_TIMINGS.panelEasing}, transform ${LOGIN_HANDOFF_TIMINGS.panelMs}ms ${LOGIN_HANDOFF_TIMINGS.panelEasing}`
      : undefined,
  };

  const subtitle = offline
    ? t('login.awb.offlineSubtitle', { defaultValue: '服务器暂时连不上。可以先进入客户端。' })
    : hasSavedSession
      ? t('login.awb.savedSessionSubtitle', { defaultValue: '已记住上次登录，可以继续进入。' })
      : t('login.awb.subtitle', { defaultValue: '输入账号和密码' });

  return (
    <div className="relative z-[9990] min-h-screen">
      <LoginStage groupStyle={groupStyle}>
        {restoring ? (
          <LoginPanel testId="login-panel-awb-restoring">
            <LoginTitleBlock title={t('login.title')} subtitle={t('login.awb.restoring', { defaultValue: '正在恢复上次登录…' })} />
            <LoginLoadingRing y={LOADING_RING.yPreparing} label={t('login.working')} />
          </LoginPanel>
        ) : (
          <LoginPanel testId="login-panel-awb">
            <form onSubmit={submit} noValidate>
              <LoginTitleBlock title={t('login.title')} subtitle={subtitle} />
              <LoginInput
                autoFocus
                disabled={busy}
                type="text"
                autoComplete="username"
                top={150}
                height={60}
                fontSize={20}
                value={operator}
                onChange={(next) => {
                  setError(null);
                  setOperator(next);
                }}
                placeholder={t('login.awb.operatorPlaceholder', { defaultValue: '账号' })}
                error={!!error}
              />
              <LoginInput
                disabled={busy}
                type="password"
                autoComplete="current-password"
                top={224}
                height={60}
                fontSize={20}
                value={password}
                onChange={(next) => {
                  setError(null);
                  setPassword(next);
                }}
                placeholder={t('login.awb.passwordPlaceholder', { defaultValue: '密码' })}
                error={!!error}
              />
              <LoginPrimaryButton
                type={hasSavedSession ? 'button' : 'submit'}
                top={318}
                disabled={busy || (!hasSavedSession && (!operator.trim() || !password))}
                loading={busy}
                testId={hasSavedSession ? 'login-awb-resume' : 'login-awb-submit'}
                onClick={
                  hasSavedSession
                    ? () => {
                        setBusy(true);
                        void restoreSavedSession()
                          .catch((cause) => setError(loginErrorMessage(cause)))
                          .finally(() => setBusy(false));
                      }
                    : undefined
                }
              >
                {busy
                  ? t('login.working')
                  : offline
                    ? t('login.awb.enterOffline', { defaultValue: '先进入客户端' })
                    : t('login.continue')}
              </LoginPrimaryButton>
              {error ? <LoginErrorText top={402}>{error}</LoginErrorText> : null}
            </form>
          </LoginPanel>
        )}
      </LoginStage>
      <div
        data-testid="login-drag-bar"
        className="absolute left-0 top-0 z-40 flex w-full items-center justify-end"
        style={{ height: DRAG_BAR_HEIGHT, WebkitAppRegion: 'drag' } as React.CSSProperties}
      >
        {!isMac ? (
          <div style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}>
            <WindowControls />
          </div>
        ) : null}
      </div>
    </div>
  );
}
