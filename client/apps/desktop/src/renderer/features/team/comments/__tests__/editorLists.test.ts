// @vitest-environment jsdom
import { getSchema } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import HardBreak from '@tiptap/extension-hard-break';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import { describe, expect, it } from 'vitest';

import { ComposerBulletList, ComposerListItem, ComposerOrderedList } from '@/components/new-chat/ComposerListNodes';

import { fragmentToMarkdown, markdownToDoc, TeamMention } from '../CommentEditor';

const schema = getSchema([Document, Paragraph, Text, HardBreak, TeamMention, ComposerListItem, ComposerBulletList, ComposerOrderedList]);
const roundTrip = (md: string, lists: boolean) => fragmentToMarkdown(schema.nodeFromJSON(markdownToDoc(md, lists)).content);

describe('CommentEditor lists', () => {
  it('turns list rows into list nodes and writes them back as Markdown', () => {
    const md = '目标：\n- 写清楚\n- 带上 [@Eve](mention://employee/e1)\n1. 第一步\n2. 第二步\n```\nnpm test\n```';
    const doc = markdownToDoc(md, true);
    expect(doc.content?.map((n) => n.type)).toEqual(['paragraph', 'bulletList', 'orderedList', 'paragraph', 'paragraph', 'paragraph']);
    expect(roundTrip(md, true)).toBe(md);
  });

  it('keeps list rows as plain paragraphs when lists are off (comments)', () => {
    expect(markdownToDoc('- a\n- b').content?.map((n) => n.type)).toEqual(['paragraph', 'paragraph']);
    expect(roundTrip('- a\n- b', false)).toBe('- a\n- b');
  });
});
