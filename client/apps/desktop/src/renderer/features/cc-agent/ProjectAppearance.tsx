import { createContext, useRef, useState } from 'react';
import {
  BookOpen, Briefcase, ChartColumn, Code, Database, Folder, Rocket,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { SelectField } from '@/components/ui/select';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import type { Session } from '@/lib/ccAgent.types';
import { MAX_PROJECT_ALIAS_LENGTH, PROJECT_ICONS, type ProjectIcon } from '../../../shared/projectAliases';
import {
  isAwbBackedSession, isAwbDefaultWorkdir, parseAwbWorkdirParts,
} from '../../../shared/awbProfile';
import { useProjectAliases } from './hooks/useProjectAliases';
import { projectIdentityKeyForSession } from './lib/projectGrouping';

type Appearance = ReturnType<typeof useProjectAliases>;
export const ProjectAppearanceContext = createContext<Appearance | null>(null);

const symbols = { code: Code, book: BookOpen, rocket: Rocket, chart: ChartColumn, database: Database, briefcase: Briefcase };

export function SoloProjectIcon({ icon, className }: { icon: ProjectIcon | undefined; className?: string }) {
  const Symbol = icon ? symbols[icon] : Folder;
  return <Symbol size={15} strokeWidth={1.8} className={className} aria-hidden />;
}

export function ProjectAppearanceDialog({ appearance, projectKey, suggestedName, workingDir, onClose }: {
  appearance: Appearance;
  projectKey: string;
  suggestedName: string;
  workingDir: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState<string>();
  const [icon, setIcon] = useState<ProjectIcon | ''>();
  const [saving, setSaving] = useState(false);
  const busy = useRef(false);
  const owner = useRef(getDataOwnerGeneration());
  const canSave = appearance.ready && isDataOwnerGenerationCurrent(owner.current);
  const selectedIcon = icon ?? appearance.icons.get(projectKey) ?? '';
  const visibleName = name ?? appearance.aliases.get(projectKey) ?? '';
  const save = async () => {
    if (busy.current || !canSave) return;
    busy.current = true;
    setSaving(true);
    try {
      await appearance.updateAlias(projectKey, visibleName, selectedIcon || null);
      onClose();
    } catch {
      toast.error(t('ccAgent.sidebar.projectAlias.renameFailed'));
    } finally {
      busy.current = false;
      setSaving(false);
    }
  };

  return (
    <ConfirmDialog
      open
      onOpenChange={(next) => { if (!next && !busy.current) onClose(); }}
      title={t('ccAgent.sidebar.projectAppearance.title')}
      description={workingDir}
      confirmText={t('settings.userProfile.edit.save')}
      confirmDisabled={!canSave}
      loading={saving}
      onConfirm={() => void save()}
      content={
        <div className="flex flex-col gap-4">
          <label className="flex flex-col gap-1.5 text-13">
            {t('ccAgent.sidebar.projectAppearance.name')}
            <input
              value={visibleName}
              disabled={saving || !canSave}
              placeholder={suggestedName}
              maxLength={MAX_PROJECT_ALIAS_LENGTH}
              onChange={(event) => setName(event.target.value)}
              className="w-full rounded-md border border-[var(--border-default)] bg-[var(--settings-input-bg)] px-2.5 py-2"
            />
          </label>
          <div className="flex items-center justify-between gap-3 text-13">
            {t('ccAgent.sidebar.projectAppearance.icon')}
            <SelectField
              disabled={saving || !canSave}
              ariaLabel={t('ccAgent.sidebar.projectAppearance.icon')}
              value={selectedIcon}
              onValueChange={setIcon}
              options={[
                {
                  value: '', label: t('ccAgent.sidebar.projectAppearance.defaultIcon'),
                  icon: <Folder size={15} aria-hidden />,
                },
                ...PROJECT_ICONS.map((value) => ({
                  value,
                  label: t(`ccAgent.sidebar.projectAppearance.icons.${value}`),
                  icon: <SoloProjectIcon icon={value} />,
                })),
              ]}
            />
          </div>
        </div>
      }
    />
  );
}

export function SessionProjectAppearance({ session }: { session: Session }) {
  if (!isAwbBackedSession(session.workingDir, session.remoteHostId, session.deviceLinkDeviceId) ||
    !session.workingDir || isAwbDefaultWorkdir(session.workingDir) ||
    session.deviceLinkDeviceId || session.source === 'review') return null;
  const workingDir = session.workingDir.startsWith('awb://')
    ? `awb://${parseAwbWorkdirParts(session.workingDir).workspace}`
    : session.workingDir;
  const projectKey = projectIdentityKeyForSession({ ...session, workingDir });
  return projectKey ? <SessionProjectControl key={projectKey} projectKey={projectKey} workingDir={workingDir} /> : null;
}

function SessionProjectControl({ projectKey, workingDir }: { projectKey: string; workingDir: string }) {
  const { t } = useTranslation();
  const appearance = useProjectAliases();
  const [open, setOpen] = useState(false);
  const suggestedName = workingDir.split('/').filter(Boolean).at(-1) ?? workingDir;
  const label = appearance.aliases.get(projectKey) ?? suggestedName;
  return (
    <>
      <Button
        variant="secondary"
        tone="quiet"
        size="xs"
        className="h-7 w-7 shrink-0"
        style={WINDOW_NO_DRAG_STYLE}
        aria-label={t('ccAgent.sidebar.projectAppearance.title')}
        title={label}
        onClick={() => setOpen(true)}
      >
        <SoloProjectIcon icon={appearance.icons.get(projectKey)} />
      </Button>
      {open && (
        <ProjectAppearanceDialog appearance={appearance} projectKey={projectKey}
          workingDir={workingDir} suggestedName={suggestedName} onClose={() => setOpen(false)} />
      )}
    </>
  );
}
