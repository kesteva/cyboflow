/**
 * @mention helpers for the composer: pure functions over the text and the caret. A mention is an `@` at the start
 * of the text or after whitespace, followed by handle characters (lower-case letters, digits and hyphens, the shape
 * of an agent handle). Matching is case-insensitive and always against the handles of the thread's CURRENT members.
 */

/** A member a mention can name; a member this computer has no handle for cannot be mentioned. */
export interface MentionableMember {
  agentId: string;
  handle: string | null;
}

export interface MentionQuery {
  /** Index of the `@`. */
  start: number;
  /** What was typed after it, up to the caret ('' right after the `@`). */
  query: string;
}

const HANDLE_CHAR = /[A-Za-z0-9-]/;

/** The mention being typed at `caret`, or null when the caret is not inside one. */
export function findMentionQuery(text: string, caret: number): MentionQuery | null {
  const end = Math.max(0, Math.min(caret, text.length));
  let i = end;
  while (i > 0 && HANDLE_CHAR.test(text[i - 1])) i--;
  if (i === 0 || text[i - 1] !== '@') return null;
  const at = i - 1;
  if (at > 0 && !/\s/.test(text[at - 1])) return null;
  return { start: at, query: text.slice(i, end) };
}

/**
 * Replace the mention being typed at `caret` with `@handle ` (a space after, unless one follows already) and say
 * where the caret goes. Returns the input unchanged when the caret is not inside a mention.
 */
export function completeMention(text: string, caret: number, handle: string): { text: string; caret: number } {
  const q = findMentionQuery(text, caret);
  if (q === null) return { text, caret };
  let tail = text.slice(Math.max(0, Math.min(caret, text.length)));
  // Finish the word the caret sits in the middle of.
  const rest = /^[A-Za-z0-9-]*/.exec(tail);
  tail = tail.slice(rest === null ? 0 : rest[0].length);
  const insert = `@${handle}${tail.startsWith(' ') ? '' : ' '}`;
  const head = text.slice(0, q.start) + insert;
  return { text: head + tail, caret: head.length + (tail.startsWith(' ') ? 1 : 0) };
}

const TOKEN = /(^|\s)@([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)/g;

/**
 * The lower-cased handles of current members that appear in `text` as whole `@handle` tokens, each once, in order
 * of first appearance: '@duet-2' does not name '@duet'.
 */
export function extractMentions(text: string, members: readonly MentionableMember[]): string[] {
  const known = new Set(members.flatMap((m) => (m.handle === null ? [] : [m.handle.toLowerCase()])));
  const out: string[] = [];
  for (const m of text.matchAll(TOKEN)) {
    const handle = m[2].toLowerCase();
    if (known.has(handle) && !out.includes(handle)) out.push(handle);
  }
  return out;
}

/** The agent ids behind {@link extractMentions}, which is what a post carries (no mention addresses everyone). */
export function mentionedAgentIds(text: string, members: readonly MentionableMember[]): string[] {
  const handles = extractMentions(text, members);
  return handles.flatMap((h) => members.filter((m) => m.handle?.toLowerCase() === h).map((m) => m.agentId));
}

/** Member handles that start with what was typed after the `@`, in member order. */
export function matchingMembers<T extends MentionableMember>(members: readonly T[], query: string): T[] {
  const q = query.toLowerCase();
  return members.filter((m) => m.handle !== null && m.handle.toLowerCase().startsWith(q));
}
