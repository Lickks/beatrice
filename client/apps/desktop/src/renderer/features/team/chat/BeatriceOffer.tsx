/**
 * 浮动对话顶部的「启用 Beatrice」条：团队空间还没有内置助手时出（照 Multica「Start with Mika」，按需建，不自动建）。
 * 选引擎后点「启用」，服务端以我为所有者建好（已有就原样返回）；建好就切到它开新对话。被归档的 Beatrice 不在这里恢复。
 */
import { Sparkles } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { toast } from '@/lib/toast';

import { decodeTeamError } from '../api';
import { ENGINE_LABEL, ENGINES, employeeApi, type Engine } from '../employees/types';
import { teamQueryClient } from '../query/client';
import { employeeListOptions } from '../query/queries';

export function BeatriceOffer({
  spaceId,
  onEnabled,
}: {
  spaceId: string;
  onEnabled: (employeeId: string) => void;
}) {
  const { t, i18n } = useTranslation('teamChat');
  const [engine, setEngine] = useState<Engine>('claude');
  const [busy, setBusy] = useState(false);
  const enable = async () => {
    setBusy(true);
    try {
      const emp = await employeeApi.enableBeatrice(spaceId, {
        engine,
        language: i18n.language.startsWith('zh') ? 'zh' : 'en',
      });
      await teamQueryClient.invalidateQueries({ queryKey: employeeListOptions(spaceId).queryKey });
      if (emp.archived_at) toast.error(t('beatrice.archived'));
      else onEnabled(emp.id);
    } catch (e) {
      toast.error(decodeTeamError(e).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div
      data-beatrice-offer
      className="flex shrink-0 flex-col gap-2 border-b border-[var(--border-default)] bg-[var(--surface-hover)] px-4 py-3"
    >
      <div className="flex items-start gap-2">
        <Sparkles size={16} className="mt-0.5 shrink-0 text-[var(--text-secondary)]" />
        <div className="min-w-0">
          <p className="text-13 font-medium text-[var(--text-primary)]">{t('beatrice.title')}</p>
          <p className="text-12 text-[var(--text-secondary)]">{t('beatrice.hint')}</p>
        </div>
      </div>
      <div className="flex items-center justify-end gap-2">
        <SegmentedControl<Engine>
          aria-label={t('beatrice.engine')}
          value={engine}
          onValueChange={setEngine}
          options={ENGINES.map((e) => ({ value: e, label: ENGINE_LABEL[e] }))}
        />
        <Button variant="cta" size="sm" compact disabled={busy} onClick={() => void enable()}>
          {t('beatrice.enable')}
        </Button>
      </div>
    </div>
  );
}
