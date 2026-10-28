/**
 * AI 起草的示例（照 Multica Agent Builder 的三条示例）：点一下就把这句话交给 AI。
 * 「让 AI 起草」第一步的输入框下面和对话栏还没有对话时各放一份。
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';

const EXAMPLE_KEYS = ['review', 'research', 'assistant'] as const;

export function DraftExamples({
  onPick,
  disabled,
}: {
  onPick: (text: string) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation('teamEmployees');
  return (
    <div className="flex flex-wrap gap-2" aria-label={t('create.examples.title')} role="group">
      {EXAMPLE_KEYS.map((key) => {
        const text = t(`create.examples.${key}`);
        return (
          <Button
            key={key}
            variant="secondary"
            size="xs"
            disabled={disabled}
            onClick={() => onPick(text)}
          >
            {text}
          </Button>
        );
      })}
    </div>
  );
}

/** 等待中的已用秒数；不等待时归零 */
export function useElapsedSeconds(active: boolean): number {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    setSeconds(0);
    if (!active) return;
    const started = Date.now();
    const timer = setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return seconds;
}
