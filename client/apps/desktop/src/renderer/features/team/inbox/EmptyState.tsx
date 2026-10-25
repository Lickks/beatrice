/**
 * 收件箱、我的任务的空状态（照 Solo 自动化页空状态）：居中圆底图标 + 一句话 + 说明 + 按钮。
 *
 *   <EmptyState icon={Inbox} title="暂无通知" hint="…" action={<Button>…</Button>} />
 */
import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';

export function EmptyState({ icon: Icon, title, hint, action }: { icon: LucideIcon; title: string; hint?: string; action?: ReactNode }) {
  return (
    <div className="flex h-full min-h-[240px] flex-col items-center justify-center gap-3 px-6 py-12 text-center">
      <div className="flex h-16 w-16 items-center justify-center rounded-full bg-[var(--chat-input-chip-bg)]">
        <Icon size={28} strokeWidth={1.5} className="text-[var(--cmd-palette-item-meta)]" />
      </div>
      <h2 className="text-base font-medium text-[var(--msg-assistant-text)]">{title}</h2>
      {hint && <p className="max-w-sm text-13 text-[var(--cmd-palette-item-meta)] [text-wrap:balance]">{hint}</p>}
      {action && <div className="mt-1 flex items-center gap-2">{action}</div>}
    </div>
  );
}
