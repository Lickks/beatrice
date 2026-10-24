// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { SUPPORTED_LOCALES } from '../../../../shared/locale';
import en from '@/i18n/locales/en/common.json';
import zhCN from '@/i18n/locales/zh-CN/common.json';
import zhTW from '@/i18n/locales/zh-TW/common.json';
import ja from '@/i18n/locales/ja/common.json';
import ko from '@/i18n/locales/ko/common.json';

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn() }),
}));
vi.mock('@/hooks/useCodexRuntimeRoute', () => ({
  useCodexRuntimeRoute: () => ({ authInjection: 'env-key' }),
}));
vi.mock('@/hooks/useCodexSessionExpiredPrompt', () => ({
  isCodexSessionExpiredError: () => false,
  useCodexSessionExpiredPrompt: () => vi.fn(),
}));
vi.mock('@/hooks/useProviders', () => ({
  useProviders: () => ({ providers: [], refetch: vi.fn() }),
}));
vi.mock('@/hooks/useCodexAuth', () => ({
  useCodexAuth: () => ({ state: { kind: 'disconnected' } }),
  isChatGptConnectionConnected: () => false,
}));
import { ErrorBanner } from '../ErrorBanner';
import { ErrorMessageCard } from '../ErrorMessageCard';
import { ErrorTailErrorBanner } from '../InterruptedTurnBanner';
import { remoteErrorMessageForBanner } from '@/lib/makerChatStore';

const locales = { en, 'zh-CN': zhCN, 'zh-TW': zhTW, ja, ko };
type RemoteCode = keyof typeof en.chat.remoteError;

async function makeI18n(locale: (typeof SUPPORTED_LOCALES)[number], onlyActive = false) {
  const i18n = createInstance();
  await i18n.init({
    lng: locale,
    fallbackLng: 'en',
    resources: onlyActive
      ? { [locale]: { translation: locales[locale] } }
      : Object.fromEntries(
          Object.entries(locales).map(([lng, common]) => [lng, { translation: common }]),
        ),
  });
  return i18n;
}

afterEach(cleanup);

describe.each(SUPPORTED_LOCALES)('error presentation in %s', (locale) => {
  it('keeps the localized blocked-input fallback visible instead of a reply-failure summary', async () => {
    const i18n = await makeI18n(locale);
    render(
      <I18nextProvider i18n={i18n}>
        <ErrorMessageCard kind="blocked-input" message={i18n.t('chat.ghostHook.blockedFallback')} />
      </I18nextProvider>,
    );
    expect(screen.getByText(locales[locale].chat.ghostHook.blockedFallback)).toBeTruthy();
    expect(screen.queryByText(locales[locale].chat.errorBanner.replyFailed)).toBeNull();
    expect(screen.queryByText(locales[locale].chat.errorBanner.networkShowRaw)).toBeNull();
  });

  it.each(['REMOTE_PROVIDER_UNSUPPORTED', 'DEVICE_LINK_MEDIA_TRANSFER_FAILED', 'SSH_HARNESS_SWITCH_UNSUPPORTED', 'MODEL_SELECTION_UNAVAILABLE', 'HARNESS_SWITCH_NOT_READY'] as const)(
    'preserves curated %s guidance in history and follows language changes',
    async (code: RemoteCode) => {
      const i18n = await makeI18n(locale);
      const message = `Error invoking remote method device-link:invoke: Error: [${code}] upstream fallback api_key=private-test-value`;
      render(
        <I18nextProvider i18n={i18n}>
          <ErrorMessageCard message={message} />
        </I18nextProvider>,
      );
      expect(screen.getByText(locales[locale].chat.remoteError[code])).toBeTruthy();
      expect(screen.queryByText(/upstream fallback/)).toBeNull();
      fireEvent.click(screen.getByText(i18n.t('chat.errorBanner.networkShowRaw')));
      expect(screen.getByText(/upstream fallback/).textContent).toContain('[REDACTED]');
      expect(screen.queryByText(/private-test-value/)).toBeNull();
      const next = locale === 'en' ? 'ja' : 'en';
      await act(async () => {
        await i18n.changeLanguage(next);
      });
      expect(screen.getByText(locales[next].chat.remoteError[code])).toBeTruthy();
    },
  );

  it.each(['live', 'tail'] as const)(
    'keeps known remote recovery guidance in the %s banner across language changes',
    async (surface) => {
      const i18n = await makeI18n(locale);
      const code = 'REMOTE_PROVIDER_UNSUPPORTED';
      const rawRemoteError = `[${code}] upstream HTTP 502 api_key=private-test-value`;
      const bannerError = remoteErrorMessageForBanner(rawRemoteError);
      expect(bannerError).toContain(`[${code}]`);
      render(
        <I18nextProvider i18n={i18n}>
          {surface === 'live' ? (
            <ErrorBanner error={bannerError} onRetry={vi.fn()} />
          ) : (
            <ErrorTailErrorBanner errorText={bannerError} onContinue={vi.fn()} onDismiss={vi.fn()} />
          )}
        </I18nextProvider>,
      );
      expect(screen.getByText(locales[locale].chat.remoteError[code])).toBeTruthy();
      expect(screen.queryByText(locales[locale].chat.errorBanner.replyFailed)).toBeNull();
      fireEvent.click(screen.getByText(locales[locale].chat.errorBanner.networkShowRaw));
      expect(screen.getByText(/upstream HTTP 502/).textContent).toContain('[REDACTED]');
      expect(screen.queryByText(/private-test-value/)).toBeNull();
      const next = locale === 'en' ? 'ja' : 'en';
      await act(async () => {
        await i18n.changeLanguage(next);
      });
      expect(screen.getByText(locales[next].chat.remoteError[code])).toBeTruthy();
    },
  );

  it('does not mistake an unknown remote-code fallback for localized guidance', async () => {
    const i18n = await makeI18n(locale, true);
    render(
      <I18nextProvider i18n={i18n}>
        <ErrorMessageCard message="[REMOTE_UNKNOWN] Arbitrary English diagnostics" />
      </I18nextProvider>,
    );
    expect(screen.getByText(locales[locale].chat.errorBanner.replyFailed)).toBeTruthy();
    expect(screen.queryByText(/Arbitrary English/)).toBeNull();
  });

  it.each(['live', 'history'] as const)(
    'hides unknown English errors and redacts details in %s',
    async (surface) => {
      const i18n = await makeI18n(locale, true);
      const error = 'Unexpected provider failure; api_key=private-test-value';
      render(
        <I18nextProvider i18n={i18n}>
          {surface === 'live' ? (
            <ErrorBanner error={error} onRetry={vi.fn()} />
          ) : (
            <ErrorMessageCard message={error} />
          )}
        </I18nextProvider>,
      );
      expect(screen.getByText(locales[locale].chat.errorBanner.replyFailed)).toBeTruthy();
      expect(screen.queryByText(/Unexpected provider/)).toBeNull();
      fireEvent.click(screen.getByText(locales[locale].chat.errorBanner.networkShowRaw));
      expect(screen.getByText(/Unexpected provider failure/).textContent).toContain('[REDACTED]');
      expect(screen.queryByText(/private-test-value/)).toBeNull();
    },
  );
});
