/**
 * SidebarQuotaEntry — 侧栏底部的全局额度入口(Solo / Team 共用 Shell)。
 *
 * 会话底栏的 TodaySpendChip 只在会话里出现;账号额度本身与会话无关,这里在任何页面都能看:
 *   - 行上常驻两个数:所有 5 小时窗口(我的额度 + 两个引擎)和所有周限里剩余最少的那个。
 *   - 点开 / 悬停弹出 QuotaHoverCard:「我的额度」单独一段(两个引擎共用一份每人 5 小时预算),
 *     下面 Claude、Codex 各一段;引擎走网关、没有订阅时如实写「没有订阅余量」。
 * 数据与会话 chip 同源:Claude 走 useAwbClaudeSubscriptionUsage 的共享 store(节点代查,
 * 3 分钟共享轮询);Codex 订阅余量读 useAccountUsage 的账号快照,挂载 / 打开时请 main 经
 * 节点 RPC `codex_subscription_usage` 补一次。本任务已用 / 最近一轮仍只在任务底栏。
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import { Gauge } from 'lucide-react';

import { cn } from '@/lib/utils';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  STATUS_CARD_HOVER_CLOSE_GRACE_MS,
  STATUS_CARD_HOVER_OPEN_DELAY_MS,
} from '@/lib/statusBarCards';
import { useAwbClaudeSubscriptionUsage } from '@/hooks/useAwbClaudeSubscriptionUsage';
import { requestCodexAccountRefresh, useAccountUsage } from '@/hooks/useAccountUsage';
import { useAwbRemoteCatalog } from '@/hooks/useAwbRemoteCatalog';
import { QuotaHoverCard } from '@/components/status/QuotaHoverCard';
import { quotaSeverity } from '@/components/status/QuotaBar';
import {
  buildClaudeUsageCard,
  buildCodexUsageCard,
  myQuotaWindow,
  type UsageCardAccount,
} from '@/components/status/usageCardModel';

const SEVERITY_TEXT = {
  normal: 'text-[var(--sidebar-nav-text)]',
  warn: 'text-[var(--quota-bar-warn)]',
  crit: 'text-[var(--quota-bar-crit)]',
} as const;

/** 一组窗口里用得最多的那个(剩余最少);没有窗口返回 null。 */
function maxUtilization(
  accounts: ReadonlyArray<UsageCardAccount>,
  pick: (key: string, title: string) => boolean,
): number | null {
  let max: number | null = null;
  for (const { windows } of accounts)
    for (const { key, title, window } of windows)
      if (pick(key, title)) max = Math.max(max ?? 0, window.utilization);
  return max;
}

export function SidebarQuotaEntry(): React.JSX.Element {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const [open, setOpen] = React.useState(false);
  const hoverTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  const claude = useAwbClaudeSubscriptionUsage(true);
  const codexCatalog = useAwbRemoteCatalog('awb', 'codex');
  const codexSubscription = codexCatalog.authMode === 'claude_subscription';
  const codexUsage = useAccountUsage(undefined, codexSubscription ? 'codex' : undefined);

  // 挂载时补一次给行上的数,打开卡片时再补一次;会话里的实时额度另由 daemon 每轮推送。
  const codexRefreshed = React.useRef(false);
  React.useEffect(() => {
    if (!codexSubscription || (codexRefreshed.current && !open)) return;
    codexRefreshed.current = true;
    requestCodexAccountRefresh();
  }, [codexSubscription, open]);
  React.useEffect(() => () => {
    if (hoverTimer.current) clearTimeout(hoverTimer.current);
  }, []);

  const nowMs = Date.now();
  const sharedNote = t('quotaCard.sharedNodeNote');
  const noSubscription = t('sidebarQuota.noSubscription');
  const mine = myQuotaWindow(claude.snapshot?.myQuota, t);
  const mineAccount: UsageCardAccount = {
    title: t('sidebarQuota.title'),
    windows: mine ? [mine] : [],
  };
  const claudeSnapshot = claude.snapshot;
  const claudeHasSubscription = Boolean(
    claudeSnapshot &&
      (claudeSnapshot.fiveHour || claudeSnapshot.sevenDay || (claudeSnapshot.scoped?.length ?? 0) > 0),
  );
  const claudeAccount: UsageCardAccount =
    claude.status === 'idle'
      ? buildClaudeUsageCard(null, t, sharedNote)
      : claudeHasSubscription && claudeSnapshot
        ? buildClaudeUsageCard({ ...claudeSnapshot, myQuota: null }, t, sharedNote)
        : { title: 'Claude', windows: [], emptyText: noSubscription };
  const codexAccount: UsageCardAccount = codexSubscription
    ? {
        ...buildCodexUsageCard(
          // credits 是平台账号的加购点数,用户充不了也用不上,与会话卡片一样不展示。
          codexUsage ? { ...codexUsage, credits: undefined } : null,
          null,
          t,
          nowMs,
          locale,
        ),
        title: 'Codex',
        note: sharedNote,
      }
    : {
        title: 'Codex',
        windows: [],
        emptyText: codexCatalog.loading ? t('quotaCard.waiting') : noSubscription,
      };
  const accounts = [mineAccount, claudeAccount, codexAccount];

  const fiveHourLabel = t('quotaCard.fiveHourLabel');
  const weeklyLabel = t('quotaCard.weeklyLabel');
  const fiveHourUsed = maxUtilization(
    accounts,
    (key, title) => key === 'my-quota' || title === fiveHourLabel,
  );
  const weeklyUsed = maxUtilization(accounts, (_key, title) => title === weeklyLabel);
  const summary = (
    [
      ['sidebarQuota.fiveHour', fiveHourUsed],
      ['sidebarQuota.weekly', weeklyUsed],
    ] as const
  ).flatMap(([key, used]) =>
    used === null
      ? []
      : [
          <span key={key} className={SEVERITY_TEXT[quotaSeverity(used)]}>
            {t(key, { percent: Math.max(0, Math.round(100 - used)) })}
          </span>,
        ],
  );

  const hoverTo = (next: boolean) => {
    if (hoverTimer.current) clearTimeout(hoverTimer.current);
    hoverTimer.current = setTimeout(
      () => setOpen(next),
      next ? STATUS_CARD_HOVER_OPEN_DELAY_MS : STATUS_CARD_HOVER_CLOSE_GRACE_MS,
    );
  };

  return (
    <div className="shrink-0 px-3 pb-1">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            data-testid="sidebar-quota-entry"
            aria-label={t('sidebarQuota.entryLabel')}
            onMouseEnter={() => hoverTo(true)}
            onMouseLeave={() => hoverTo(false)}
            className={cn(
              'flex h-8 w-full items-center gap-2.5 rounded-full px-3 text-sm font-normal text-[var(--sidebar-nav-text)] transition-colors hover:bg-sidebar-item-hover',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
            )}
          >
            <Gauge className="h-4 w-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
            <span className="shrink-0">{t('sidebarQuota.label')}</span>
            <span className="ml-auto flex min-w-0 items-center gap-1.5 truncate text-xs tabular-nums">
              {summary.flatMap((node, index) =>
                index === 0 ? [node] : [<span key={`sep-${index}`} aria-hidden="true">·</span>, node],
              )}
            </span>
          </button>
        </PopoverTrigger>
        <PopoverContent
          side="right"
          align="end"
          sideOffset={8}
          collisionPadding={8}
          // 悬停打开不抢焦点;键盘用户仍可 Tab 进卡片。
          onOpenAutoFocus={(event) => event.preventDefault()}
          className="w-auto border-0 bg-transparent p-0 shadow-none"
          onMouseEnter={() => hoverTo(true)}
          onMouseLeave={() => hoverTo(false)}
        >
          <QuotaHoverCard
            account={mineAccount}
            extraAccounts={[claudeAccount, codexAccount]}
            nowMs={nowMs}
          />
        </PopoverContent>
      </Popover>
    </div>
  );
}
