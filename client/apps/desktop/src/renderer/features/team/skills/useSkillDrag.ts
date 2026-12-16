import { useEffect, useRef, useState, type DragEvent } from 'react';

export type SkillDrag = { kind: 'skills'; ids: string[] } | { kind: 'folder'; id: string };
export type SkillDropTarget = string | null;

const SKILL_DRAG_MIME = 'application/x-beatrice-team-skill-move';

export function useSkillDrag(
  canDrop: (source: SkillDrag, target: SkillDropTarget) => boolean,
  move: (source: SkillDrag, target: SkillDropTarget) => Promise<void>,
) {
  const sourceRef = useRef<SkillDrag | null>(null);
  const [source, setSource] = useState<SkillDrag | null>(null);
  const [over, setOver] = useState<SkillDropTarget | undefined>();
  const [hovered, setHovered] = useState<SkillDropTarget | undefined>();
  const finish = () => {
    sourceRef.current = null;
    setSource(null);
    setOver(undefined);
    setHovered(undefined);
  };

  useEffect(() => {
    if (!source) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') finish();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('blur', finish);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('blur', finish);
    };
  }, [source]);

  const start = (event: DragEvent, drag: SkillDrag) => {
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(SKILL_DRAG_MIME, drag.kind);
    sourceRef.current = drag;
    setSource(drag);
    setOver(undefined);
    setHovered(undefined);
  };

  const targetProps = (target: SkillDropTarget) => ({
    onDragOver(event: DragEvent) {
      if (!sourceRef.current || !event.dataTransfer.types.includes(SKILL_DRAG_MIME)) return;
      event.stopPropagation();
      setHovered(target);
      if (!canDrop(sourceRef.current, target)) {
        event.dataTransfer.dropEffect = 'none';
        setOver(undefined);
        return;
      }
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      setOver(target);
    },
    onDragLeave(event: DragEvent) {
      if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
      setOver((current) => current === target ? undefined : current);
      setHovered((current) => current === target ? undefined : current);
    },
    onDrop(event: DragEvent) {
      const drag = sourceRef.current;
      if (!drag || !event.dataTransfer.types.includes(SKILL_DRAG_MIME)) return;
      event.preventDefault();
      event.stopPropagation();
      finish();
      if (canDrop(drag, target)) void move(drag, target);
    },
  });

  return { source, over, hovered, start, finish, targetProps };
}
