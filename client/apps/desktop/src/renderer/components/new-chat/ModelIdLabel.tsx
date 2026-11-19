import { cn } from '@/lib/utils';

export function ModelIdLabel({
  modelId,
  displayName,
  className,
}: {
  modelId: string;
  displayName: string;
  className?: string;
}) {
  if (modelId === displayName) return null;
  return (
    <div
      className={cn(
        'w-0 min-w-full break-words pt-px text-12 font-normal leading-[1.4] text-[var(--text-secondary)] [overflow-wrap:anywhere]',
        className,
      )}
    >
      {modelId}
    </div>
  );
}
