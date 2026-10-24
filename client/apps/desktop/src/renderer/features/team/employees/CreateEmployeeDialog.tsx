/**
 * 新建数字员工（照 Multica：先选「从空白开始」或「让 AI 起草」，最后都落到同一张表单，人改完再保存），
 * 传 `employee` 时是编辑：直接进表单，保存走 PATCH。
 */
import * as Dialog from '@radix-ui/react-dialog';
import { FilePlus2, Sparkles } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Textarea } from '@/components/ui/input';

import { decodeTeamError } from '../api';
import { EmployeeForm, Field } from './EmployeeForm';
import {
  EMPTY_DRAFT,
  ENGINE_LABEL,
  ENGINES,
  draftOf,
  draftPayload,
  employeeApi,
  type EmployeeDraft,
  type Engine,
  type SpaceMember,
  type TeamEmployee,
} from './types';

type Step = 'choose' | 'ai' | 'form';

export function CreateEmployeeDialog({
  open,
  onOpenChange,
  spaceId,
  members,
  employee,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  spaceId: string;
  members: SpaceMember[];
  /** 给了就是编辑 */
  employee?: TeamEmployee | null;
  onSaved: (employee: TeamEmployee) => void;
}) {
  const { t } = useTranslation('teamEmployees');
  const editing = Boolean(employee);
  const [step, setStep] = useState<Step>('choose');
  const [draft, setDraft] = useState<EmployeeDraft>(EMPTY_DRAFT);
  const [idea, setIdea] = useState('');
  const [ideaEngine, setIdeaEngine] = useState<Engine | ''>('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    setStep(employee ? 'form' : 'choose');
    setDraft(employee ? draftOf(employee) : EMPTY_DRAFT);
    setIdea('');
    setIdeaEngine('');
    setError('');
  }, [open, employee]);

  const patch = (p: Partial<EmployeeDraft>) => setDraft((d) => ({ ...d, ...p }));

  const generate = async () => {
    if (!ideaEngine) return;
    setBusy(true);
    setError('');
    try {
      const out = await employeeApi.draft(spaceId, idea.trim(), ideaEngine);
      setDraft({
        ...EMPTY_DRAFT,
        name: out.name,
        description: out.description,
        instructions: out.instructions,
        starters: out.starters ?? [],
        engine: ideaEngine,
      });
      setStep('form');
    } catch (e) {
      setError(decodeTeamError(e).message);
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    setBusy(true);
    setError('');
    try {
      const body = draftPayload(draft);
      if (employee && !employee.is_owner) {
        // Access 只有所有者能改；管理员编辑时不带这两项
        delete body.access;
        delete body.access_members;
      }
      const saved = employee
        ? await employeeApi.update(employee.id, body)
        : await employeeApi.create(spaceId, body);
      onSaved(saved);
      onOpenChange(false);
    } catch (e) {
      setError(decodeTeamError(e).message);
    } finally {
      setBusy(false);
    }
  };

  const canSave = Boolean(draft.name.trim() && draft.engine) && !busy;

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[10000]" style={WINDOW_NO_DRAG_STYLE} />
        <Dialog.Content
          className="modal-panel fixed inset-0 z-[10000] m-auto flex h-fit max-h-[calc(100vh-64px)] w-[640px] max-w-[calc(100vw-32px)] flex-col p-0"
          style={WINDOW_NO_DRAG_STYLE}
          aria-describedby={undefined}
        >
          <div className="border-b border-[var(--border-default)] px-5 py-3">
            <Dialog.Title className="text-base font-medium">
              {editing ? t('create.editTitle') : t('create.title')}
            </Dialog.Title>
          </div>
          <div className="min-h-0 flex-1 overflow-auto px-5 py-4">
            {step === 'choose' && (
              <div className="grid grid-cols-2 gap-3">
                <ChoiceCard
                  icon={<FilePlus2 size={18} />}
                  title={t('create.blank')}
                  body={t('create.blankHint')}
                  onClick={() => setStep('form')}
                />
                <ChoiceCard
                  icon={<Sparkles size={18} />}
                  title={t('create.ai')}
                  body={t('create.aiHint')}
                  onClick={() => setStep('ai')}
                />
              </div>
            )}
            {step === 'ai' && (
              <div className="flex flex-col gap-4">
                <Field label={t('create.aiDescribe')}>
                  <Textarea
                    value={idea}
                    onChange={setIdea}
                    rows={4}
                    aria-label={t('create.aiDescribe')}
                    placeholder={t('create.aiPlaceholder')}
                    maxLength={2000}
                  />
                </Field>
                <Field label={t('form.engine')}>
                  <SegmentedControl<Engine>
                    aria-label={t('form.engine')}
                    value={ideaEngine || null}
                    options={ENGINES.map((e) => ({ value: e, label: ENGINE_LABEL[e] }))}
                    onValueChange={setIdeaEngine}
                  />
                </Field>
              </div>
            )}
            {step === 'form' && (
              <EmployeeForm
                spaceId={spaceId}
                employeeId={employee?.id}
                value={draft}
                members={members}
                ownerId={employee?.owner_id}
                accessLocked={Boolean(employee && !employee.is_owner)}
                onChange={patch}
              />
            )}
            {error && <p className="mt-3 text-sm text-[var(--error-fg)]">{error}</p>}
          </div>
          <div className="flex items-center justify-end gap-2 border-t border-[var(--border-default)] px-5 py-3">
            {!editing && step !== 'choose' && (
              <Button variant="secondary" size="sm" className="mr-auto" onClick={() => setStep('choose')} disabled={busy}>
                {t('create.back')}
              </Button>
            )}
            <Button variant="secondary" size="sm" onClick={() => onOpenChange(false)} disabled={busy}>
              {t('common.cancel')}
            </Button>
            {step === 'ai' && (
              <Button size="sm" onClick={() => void generate()} disabled={!idea.trim() || !ideaEngine || busy} loading={busy}>
                {t('create.generate')}
              </Button>
            )}
            {step === 'form' && (
              <Button size="sm" onClick={() => void save()} disabled={!canSave} loading={busy}>
                {editing ? t('common.save') : t('create.submit')}
              </Button>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function ChoiceCard({ icon, title, body, onClick }: { icon: ReactNode; title: string; body: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex flex-col items-start gap-2 rounded-lg border border-[var(--border-default)] p-4 text-left hover:bg-[var(--surface-hover)]"
    >
      <span className="text-[var(--text-secondary)]">{icon}</span>
      <span className="text-sm font-medium">{title}</span>
      <span className="text-xs text-[var(--text-tertiary)]">{body}</span>
    </button>
  );
}
