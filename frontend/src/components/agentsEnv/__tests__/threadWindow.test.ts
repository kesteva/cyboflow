import { describe, it, expect } from 'vitest';
import { THREAD_BAND_SEQUENCED, threadOrderKey } from '../../../../../shared/types/persistentAgents';
import { makeMessage } from './fixtures';
import { RENDER_WINDOW, buildTimeline, computeRenderWindow, gapSize } from '../threadWindow';
import { gapRowText } from '../agentsVocabulary';

const mk = (seq: number) =>
  makeMessage({
    id: `m${seq}`,
    band: THREAD_BAND_SEQUENCED,
    seq,
    epoch: 1,
    orderKey: threadOrderKey(THREAD_BAND_SEQUENCED, seq, 1),
  });
const many = (n: number) => Array.from({ length: n }, (_, i) => mk(i + 1));

describe('computeRenderWindow', () => {
  it('latest mode shows the newest RENDER_WINDOW messages', () => {
    const w = computeRenderWindow(many(1000), { mode: 'latest' });
    expect(RENDER_WINDOW).toBe(400);
    expect(w.shown).toHaveLength(400);
    expect(w.shown[0].id).toBe('m601');
    expect(w.shown[399].id).toBe('m1000');
    expect(w.hiddenAbove).toBe(600);
    expect(w.hiddenBelow).toBe(0);
  });

  it('shows everything when there are fewer than the window', () => {
    const w = computeRenderWindow(many(30), { mode: 'latest' });
    expect(w).toMatchObject({ start: 0, hiddenAbove: 0, hiddenBelow: 0 });
    expect(w.shown).toHaveLength(30);
  });

  it('history mode starts where told and counts the newer messages it leaves out', () => {
    const w = computeRenderWindow(many(1000), { mode: 'history', startIndex: 100 });
    expect(w.shown[0].id).toBe('m101');
    expect(w.shown).toHaveLength(400);
    expect(w.hiddenAbove).toBe(100);
    expect(w.hiddenBelow).toBe(500);
  });

  it('history mode does not move when messages arrive below the window', () => {
    const before = computeRenderWindow(many(1000), { mode: 'history', startIndex: 100 });
    const after = computeRenderWindow(many(1010), { mode: 'history', startIndex: 100 });
    expect(after.shown[0].id).toBe(before.shown[0].id);
    expect(after.hiddenBelow).toBe(before.hiddenBelow + 10);
  });

  it('clamps a start index that is out of range', () => {
    expect(computeRenderWindow(many(10), { mode: 'history', startIndex: 99 }).shown).toHaveLength(1);
    expect(computeRenderWindow(many(10), { mode: 'history', startIndex: -5 }).start).toBe(0);
    expect(computeRenderWindow([], { mode: 'latest' })).toMatchObject({ shown: [], hiddenAbove: 0, hiddenBelow: 0 });
  });
});

describe('buildTimeline', () => {
  const kinds = (rows: ReturnType<typeof buildTimeline>) =>
    rows.map((r) => (r.kind === 'message' ? r.message.id : `gap:${r.gap.reason}`));

  it('puts a gap between the messages around it', () => {
    const rows = buildTimeline([mk(1), mk(2), mk(8), mk(9)], [{ fromSeq: 3, toSeq: 7, reason: 'expired' }], { firstShownIsOldest: true });
    expect(kinds(rows)).toEqual(['m1', 'm2', 'gap:expired', 'm8', 'm9']);
  });

  it('draws a gap above the oldest message held when the window reaches the oldest one', () => {
    const rows = buildTimeline([mk(5), mk(6)], [{ fromSeq: 1, toSeq: 4, reason: 'deleted' }], { firstShownIsOldest: true });
    expect(kinds(rows)).toEqual(['gap:deleted', 'm5', 'm6']);
  });

  it('leaves out a gap that belongs to the part above the window', () => {
    const rows = buildTimeline([mk(5), mk(6)], [{ fromSeq: 1, toSeq: 4, reason: 'deleted' }], { firstShownIsOldest: false });
    expect(kinds(rows)).toEqual(['m5', 'm6']);
  });

  it('keeps every reason and orders several gaps', () => {
    const rows = buildTimeline(
      [mk(4), mk(8), mk(12)],
      [
        { fromSeq: 9, toSeq: 11, reason: 'unreadable' },
        { fromSeq: 1, toSeq: 3, reason: 'deleted' },
        { fromSeq: 5, toSeq: 7, reason: 'expired' },
      ],
      { firstShownIsOldest: true },
    );
    expect(kinds(rows)).toEqual(['gap:deleted', 'm4', 'gap:expired', 'm8', 'gap:unreadable', 'm12']);
  });

  it('does not draw a gap with no message above it, and ignores rows with no position', () => {
    const pending = makeMessage({ id: 'p', seq: null });
    const rows = buildTimeline([mk(1), pending], [{ fromSeq: 5, toSeq: 6, reason: 'expired' }], { firstShownIsOldest: true });
    expect(kinds(rows)).toEqual(['m1', 'p']);
  });
});

describe('gap text', () => {
  it('says what happened to the messages, in the user\'s words', () => {
    expect(gapSize({ fromSeq: 3, toSeq: 7, reason: 'expired' })).toBe(5);
    expect(gapRowText('deleted', 1)).toBe('1 message deleted');
    expect(gapRowText('deleted', 4)).toBe('4 messages deleted');
    expect(gapRowText('expired', 5)).toBe('5 messages expired and were not kept');
    expect(gapRowText('expired', 1)).toBe('1 message expired and was not kept');
    expect(gapRowText('unreadable', 2)).toBe('2 messages could not be read');
  });
});
