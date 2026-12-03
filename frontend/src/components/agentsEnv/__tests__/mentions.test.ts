import { describe, it, expect } from 'vitest';
import { completeMention, extractMentions, findMentionQuery, matchingMembers, mentionedAgentIds } from '../mentions';

const members = [
  { agentId: 'a1', handle: 'duet' },
  { agentId: 'a2', handle: 'Muse' },
  { agentId: 'a3', handle: 'duet-2' },
  { agentId: 'a4', handle: null },
];

describe('findMentionQuery', () => {
  it('finds an @ at the start, after a space and after a newline', () => {
    expect(findMentionQuery('@', 1)).toEqual({ start: 0, query: '' });
    expect(findMentionQuery('hi @mu', 6)).toEqual({ start: 3, query: 'mu' });
    expect(findMentionQuery('hi\n@d', 5)).toEqual({ start: 3, query: 'd' });
  });

  it('reads only up to the caret', () => {
    expect(findMentionQuery('hi @muse', 6)).toEqual({ start: 3, query: 'mu' });
  });

  it('is not a mention inside a word, past a space, or with no @', () => {
    expect(findMentionQuery('me@mu', 5)).toBeNull();
    expect(findMentionQuery('hi @mu ', 7)).toBeNull();
    expect(findMentionQuery('hello', 5)).toBeNull();
    expect(findMentionQuery('', 0)).toBeNull();
  });

  it('clamps a caret outside the text', () => {
    expect(findMentionQuery('@a', 99)).toEqual({ start: 0, query: 'a' });
    expect(findMentionQuery('@a', -3)).toBeNull();
  });
});

describe('completeMention', () => {
  it('inserts "@handle " and puts the caret after the space', () => {
    expect(completeMention('hi @mu', 6, 'muse')).toEqual({ text: 'hi @muse ', caret: 9 });
  });

  it('keeps what follows, and does not add a second space', () => {
    expect(completeMention('@m and more', 2, 'muse')).toEqual({ text: '@muse and more', caret: 6 });
  });

  it('replaces the rest of the word the caret is inside', () => {
    expect(completeMention('@mu', 2, 'muse')).toEqual({ text: '@muse ', caret: 6 });
  });

  it('does nothing outside a mention', () => {
    expect(completeMention('hello', 5, 'muse')).toEqual({ text: 'hello', caret: 5 });
  });
});

describe('extractMentions', () => {
  it('returns lower-cased handles of current members, once each', () => {
    expect(extractMentions('@muse hi @Duet and @MUSE again', members)).toEqual(['muse', 'duet']);
  });

  it('a longer handle does not name a shorter one', () => {
    expect(extractMentions('@duet-2 only', members)).toEqual(['duet-2']);
    expect(extractMentions('@duet-9 only', members)).toEqual([]);
  });

  it('ignores people who are not members, and an @ inside a word', () => {
    expect(extractMentions('@someone and me@muse', members)).toEqual([]);
  });

  it('punctuation after a handle still counts', () => {
    expect(extractMentions('thanks @muse, and @duet.', members)).toEqual(['muse', 'duet']);
    expect(extractMentions('(@muse)', members)).toEqual([]);
    expect(extractMentions('@muse-', members)).toEqual(['muse']);
  });

  it('a member with no handle cannot be named', () => {
    expect(extractMentions('@null', members)).toEqual([]);
  });
});

describe('mentionedAgentIds and matchingMembers', () => {
  it('maps the handles named to agent ids', () => {
    expect(mentionedAgentIds('@muse @duet-2', members)).toEqual(['a2', 'a3']);
  });

  it('filters by prefix in member order and skips handle-less members', () => {
    expect(matchingMembers(members, 'd').map((m) => m.agentId)).toEqual(['a1', 'a3']);
    expect(matchingMembers(members, '').map((m) => m.agentId)).toEqual(['a1', 'a2', 'a3']);
    expect(matchingMembers(members, 'MU').map((m) => m.agentId)).toEqual(['a2']);
  });
});
