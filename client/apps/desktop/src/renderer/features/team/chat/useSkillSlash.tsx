/**
 * 对话输入框的斜杠菜单列出员工已启用的技能，对话页还可提供本地命令 `/side`。
 * 选中技能会插入技能 chip，选中本地命令会移除命令文本并执行。
 *
 *   const slash = useSkillSlash({ editor: picker.editor, skills: employee.skills, placement });
 *   <CommentEditor onTrigger={(t) => { picker.onTrigger(t); slash.onTrigger(t); }} onKeyDown={(e) => picker.onKeyDown(e) || slash.onKeyDown(e)} />
 *   {slash.popup}
 */
import { useCallback, useMemo, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';

import { SlashCommandMenu } from '@/components/new-chat/SlashCommandPalette';
import { addSideChatComposerCommand } from '@/components/new-chat/sideChatComposerCommand';
import type { UnifiedCommand } from '@/lib/slashCommands';

import type { CommentEditorHandle, ComposerTrigger } from '../comments/CommentEditor';
import { filterSkills } from '../skills/skills';
import { isImeComposing } from '../issues/detail/mentionOptions';
import { mentionMarkdown } from '../issues/mentions';

/** 斜杠菜单只用到这几项；数字员工详情（employees/types）和技能页（skills）的技能对象都满足 */
type SlashSkill = { id: string; name: string; description: string; enabled: boolean };

export function useSkillSlash({
  editor,
  skills,
  placement = 'above',
  onSideChat,
}: {
  editor: RefObject<CommentEditorHandle | null>;
  skills: SlashSkill[];
  placement?: 'above' | 'below';
  onSideChat?: () => void;
}) {
  const { t } = useTranslation(['teamChat', 'common']);
  const [trigger, setTrigger] = useState<ComposerTrigger | null>(null);
  const [active, setActive] = useState<number | null>(null);
  const slash = trigger?.char === '/' ? trigger : null;
  const sideDescription = onSideChat ? t('rightSidebar.tabs.sideChat.commandDescription', { ns: 'common' }) : null;
  const options = useMemo(() => {
    const query = slash?.query;
    if (query === undefined) return [];
    const side = addSideChatComposerCommand([], sideDescription)
      .filter((cmd) => cmd.name.startsWith(query.toLowerCase()));
    const matches = filterSkills(skills.filter((skill) => skill.enabled), query);
    return [
      ...matches.map((skill) => ({
        command: { kind: 'agent-skill', source: 'skill', name: skill.name, description: skill.description } satisfies UnifiedCommand,
        skill,
      })),
      ...side.map((command) => ({ command, skill: null })),
    ];
  }, [slash?.query, skills, sideDescription]);
  const commands = useMemo(() => options.map(({ command }) => command), [options]);
  // /side is an app shortcut even when a Skill description also matches "side".
  const last = commands.at(-1);
  const exactSide = last?.kind === 'desktop' && last.name === slash?.query.toLowerCase();
  const focused = Math.min(active ?? (exactSide ? commands.length - 1 : 0), commands.length - 1);
  const close = useCallback(() => setTrigger(null), []);

  const insert = ({ skill }: (typeof options)[number]) => {
    if (!slash) return;
    if (!skill) {
      editor.current?.replace(slash.from, slash.to, '');
      close();
      onSideChat?.();
      return;
    }
    editor.current?.replace(slash.from, slash.to, `${mentionMarkdown('skill', skill.id, skill.name)} `);
  };
  const onTrigger = (next: ComposerTrigger | null) => {
    setTrigger(next);
    setActive(null);
  };
  /** 弹层开着时吃掉上下 / Enter / Tab / Esc；返回 true 表示处理掉了 */
  const onKeyDown = (e: KeyboardEvent): boolean => {
    if (!options.length || isImeComposing(e)) return false;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      setActive((focused + (e.key === 'ArrowDown' ? 1 : options.length - 1)) % options.length);
      return true;
    }
    if ((e.key === 'Enter' && !e.metaKey && !e.ctrlKey) || e.key === 'Tab') {
      insert(options[focused]);
      return true;
    }
    if (e.key === 'Escape') {
      close();
      return true;
    }
    return false;
  };

  const popup = commands.length ? (
    <SlashCommandMenu
      commands={commands}
      focusedIndex={focused}
      onFocusedIndexChange={setActive}
      onSelect={(command) => {
        const option = options.find((entry) => entry.command === command);
        if (option) insert(option);
      }}
      onClose={close}
      placement={placement}
      listLabel={t('slash.label')}
      showSkillScope={false}
    />
  ) : null;

  return { onTrigger, onKeyDown, popup };
}
