// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';

import { MENTION_RE } from '../../issues/mentions';
import {
  composeAnnotatedReply,
  hasReplyIntent,
  locateReplyAnnotation,
  MAX_REPLY_ANNOTATIONS,
  normalizeReplyAnnotations,
  type ReplyAnnotation,
} from '../annotations';
import { commentDrafts, draftKeys, resetCommentDraftsForTest } from '../drafts';
import { fromMarkdown, splitMentions, toMarkdown } from '../mentionText';

const ann = (over: Partial<ReplyAnnotation>): ReplyAnnotation => ({
  id: 'a',
  sourceCommentId: 'c1',
  sourceActorName: 'Eve',
  quote: 'quoted',
  note: 'my note',
  start: 0,
  prefix: '',
  suffix: '',
  ...over,
});

describe('composeAnnotatedReply（照 Multica reply-annotation.ts）', () => {
  it('quotes each annotation, separates them with a blank paragraph, then a rule before the reply', () => {
    const out = composeAnnotatedReply('  overall  ', [ann({ quote: 'line one\nline two', note: ' fix ' }), ann({ id: 'b', quote: 'x', note: 'y' })]);
    expect(out).toBe('> line one\n> line two\n\nfix\n\n&nbsp;\n\n> x\n\ny\n\n---\n\noverall');
  });

  it('escapes punctuation so quoted mentions never parse as mentions', () => {
    const out = composeAnnotatedReply('', [ann({ quote: 'ping [@Eve](mention://employee/e1) & a_b' })]);
    expect(out).toBe('> ping &#91;@Eve&#93;&#40;mention&#58;//employee/e1&#41; &amp; a&#95;b\n\nmy note');
    expect(out.match(new RegExp(MENTION_RE.source, 'g'))).toBeNull();
  });

  it('keeps /note first, keeps leading indentation, and skips note-less annotations', () => {
    expect(composeAnnotatedReply('/note done', [ann({ quote: '\tcode' })])).toBe('/note\n\n> &nbsp;&nbsp;&nbsp;&nbsp;code\n\nmy note\n\n---\n\ndone');
    expect(composeAnnotatedReply('plain', [ann({ note: '  ' })])).toBe('plain');
    expect(hasReplyIntent(' ', [ann({ note: '' })])).toBe(false);
    expect(hasReplyIntent(' ', [ann({})])).toBe(true);
  });

  it('relocates only an unambiguous quote', () => {
    expect(locateReplyAnnotation('aa quoted bb', ann({ prefix: 'aa ', suffix: ' bb' }))).toBe(3);
    expect(locateReplyAnnotation('quoted quoted', ann({}))).toBeNull();
    expect(normalizeReplyAnnotations([ann({}), ann({ quote: 'x'.repeat(4001) }), { bad: 1 }])).toHaveLength(1);
  });
});

describe('comment drafts', () => {
  beforeEach(() => {
    localStorage.clear();
    resetCommentDraftsForTest();
  });

  it('persists per space + issue + reply target, sets the reply target, caps at 20 and expires after 30 days', () => {
    const key = draftKeys.reply('s1', 'i1', 'root');
    commentDrafts.setContent(key, 'hello');
    expect(commentDrafts.addAnnotation(key, ann({ sourceCommentId: 'r2' }))).toBe(true);
    expect(commentDrafts.get(key).replyTarget).toEqual({ commentId: 'r2', actorName: 'Eve' });
    for (let i = 1; i < MAX_REPLY_ANNOTATIONS; i++) commentDrafts.addAnnotation(key, ann({ id: `a${i}` }));
    expect(commentDrafts.addAnnotation(key, ann({ id: 'over' }))).toBe(false);
    // 新评论草稿（任务描述的批注）没有回复目标
    const fresh = draftKeys.new('s1', 'i1');
    commentDrafts.addAnnotation(fresh, ann({ sourceCommentId: 'description:i1' }));
    expect(commentDrafts.get(fresh).replyTarget).toBeUndefined();

    resetCommentDraftsForTest();
    expect(commentDrafts.get(key).content).toBe('hello');
    expect(commentDrafts.get(key).annotations).toHaveLength(MAX_REPLY_ANNOTATIONS);

    const stale = JSON.parse(localStorage.getItem('beatrice.team.commentDrafts.v1')!);
    stale[key].updatedAt = Date.now() - 31 * 24 * 3600 * 1000;
    localStorage.setItem('beatrice.team.commentDrafts.v1', JSON.stringify(stale));
    resetCommentDraftsForTest();
    expect(commentDrafts.get(key).content).toBe('');
    commentDrafts.clear(fresh);
    expect(commentDrafts.get(fresh).annotations).toEqual([]);
  });
});

describe('composer mention chips', () => {
  it('round-trips structured mentions and leaves plain @text alone', () => {
    const md = 'hi [@Eve Bot](mention://employee/e1), see [ACM-2](mention://issue/i2) @Evelyn';
    const { text, tokens } = fromMarkdown(md);
    expect(text).toBe('hi @Eve Bot, see ACM-2 @Evelyn');
    expect(toMarkdown(text, tokens)).toBe(md);
    expect(toMarkdown('hello @Bob', tokens)).toBe('hello @Bob');
    expect(splitMentions(text, tokens).filter((s) => s.token).map((s) => s.text)).toEqual(['@Eve Bot', 'ACM-2']);
  });
});
