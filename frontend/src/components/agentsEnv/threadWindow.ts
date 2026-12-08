/**
 * What part of a long thread the view puts on screen, and where the closed gaps go. Pure.
 *
 * At most RENDER_WINDOW messages are rendered. 'latest' shows the newest ones; 'history' shows a window that starts
 * at a message the reader scrolled up to and does not move when new messages arrive (a "Jump to latest" button
 * brings the reader back). Gap rows stand in for runs of positions the account no longer holds.
 */
import type { ThreadGapT, ThreadMessage } from './types';

/** The most messages rendered at once. */
export const RENDER_WINDOW = 400;

export type WindowMode = 'latest' | 'history';

export interface RenderWindow {
  shown: ThreadMessage[];
  /** Index (in the full list) of the first shown message. */
  start: number;
  hiddenAbove: number;
  hiddenBelow: number;
}

/** The window over `messages`; in 'history' mode it starts at `startIndex` (clamped), never past the list. */
export function computeRenderWindow(
  messages: readonly ThreadMessage[],
  opts: { mode: 'latest' } | { mode: 'history'; startIndex: number },
): RenderWindow {
  const total = messages.length;
  let start: number;
  if (opts.mode === 'latest') start = Math.max(0, total - RENDER_WINDOW);
  else start = Math.max(0, Math.min(Math.floor(opts.startIndex), Math.max(0, total - 1)));
  const end = Math.min(total, start + RENDER_WINDOW);
  return { shown: messages.slice(start, end), start, hiddenAbove: start, hiddenBelow: total - end };
}

export type TimelineRow =
  | { kind: 'message'; message: ThreadMessage }
  | { kind: 'gap'; key: string; gap: ThreadGapT };

/**
 * The shown messages with each closed gap placed before the first shown message that sits above it. A gap with no
 * sequenced message above it (the thread's newest records are all it covers) is not drawn; one that falls above the
 * first shown message is drawn only when that message is the first one the reader has loaded.
 */
export function buildTimeline(
  shown: readonly ThreadMessage[],
  gaps: readonly ThreadGapT[],
  opts: { firstShownIsOldest: boolean },
): TimelineRow[] {
  const rows: TimelineRow[] = [];
  const pending = [...gaps].sort((a, b) => a.fromSeq - b.fromSeq);
  let g = 0;
  const flushBefore = (seq: number): void => {
    while (g < pending.length && pending[g].toSeq < seq) {
      rows.push({ kind: 'gap', key: `gap:${pending[g].fromSeq}-${pending[g].toSeq}`, gap: pending[g] });
      g++;
    }
  };
  let seenSequenced = false;
  for (const m of shown) {
    if (m.seq !== null) {
      if (!seenSequenced && !opts.firstShownIsOldest) {
        // Gaps above the window's first message belong to the part that is not on screen.
        while (g < pending.length && pending[g].toSeq < m.seq) g++;
      } else {
        flushBefore(m.seq);
      }
      seenSequenced = true;
    }
    rows.push({ kind: 'message', message: m });
  }
  return rows;
}

/** How many positions a gap covers. */
export function gapSize(gap: ThreadGapT): number {
  return gap.toSeq - gap.fromSeq + 1;
}
