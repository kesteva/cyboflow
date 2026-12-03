/** The enable dialog's disclosure and the thread-menu confirmations are pinned: a wording change is deliberate. */
import { describe, it, expect } from 'vitest';
import { HISTORY_DISCLOSURE_VERSION } from '../../../../../shared/types/persistentAgents';
import {
  HISTORY_DELETE_CONFIRM_MESSAGE,
  HISTORY_DISCLOSURE_POINTS,
  HISTORY_DISCLOSURE_DELETE,
  HISTORY_DISCLOSURE_ENCRYPTION,
  HISTORY_DISCLOSURE_HOW_LONG,
  HISTORY_DISCLOSURE_KEPT,
  HISTORY_DISCLOSURE_RECOVERY,
  HISTORY_DISCLOSURE_TEXT_VERSION,
  HISTORY_DISCLOSURE_WHERE,
  THREAD_CLEAR_CONFIRM_MESSAGE,
  THREAD_DELETE_CONFIRM_MESSAGE,
  formatKeptBytes,
  formatKeptOfQuota,
} from './historyCopy';

describe('history disclosure (draft text, pinned)', () => {
  it('says exactly this, in this order, as version 1 of the disclosure', () => {
    // The version and the text are pinned as one pair: changing a point fails here until both the version (in
    // shared/types/persistentAgents.ts) and this test are updated, so users who acknowledged the old text are asked again.
    expect({ version: HISTORY_DISCLOSURE_VERSION, points: HISTORY_DISCLOSURE_POINTS }).toEqual({ version: 1, points: [
      'What is kept: every message and link in every thread, from now on. Messages written earlier are not added.',
      "Where: on cyboflow's servers, which run on Cloudflare.",
      "How it is protected: it is encrypted in storage with a key cyboflow's service holds, and the running service can read it. It is not end-to-end encrypted, so cyboflow's operator and Cloudflare can reach it.",
      'How long: until you delete it. With this off, a message is removed after 7 days.',
      "Deleted data can stay in Cloudflare's recovery history, still encrypted, for about 30 days.",
      'How to delete: delete one thread from its menu, or choose Delete history in my account in Settings. Turning this off does not delete what is already kept.',
    ] });
  });

  it('the dialog acknowledges the version of this text', () => {
    expect(HISTORY_DISCLOSURE_TEXT_VERSION).toBe(HISTORY_DISCLOSURE_VERSION);
  });

  it('covers each point the design lists, so none can be dropped quietly', () => {
    expect(HISTORY_DISCLOSURE_KEPT).toMatch(/every message and link in every thread, from now on/);
    expect(HISTORY_DISCLOSURE_WHERE).toMatch(/cyboflow's servers.*Cloudflare/);
    expect(HISTORY_DISCLOSURE_ENCRYPTION).toMatch(/encrypted in storage with a key cyboflow's service holds/);
    expect(HISTORY_DISCLOSURE_ENCRYPTION).toMatch(/running service can read it/);
    expect(HISTORY_DISCLOSURE_ENCRYPTION).toMatch(/not end-to-end encrypted/);
    expect(HISTORY_DISCLOSURE_HOW_LONG).toMatch(/until you delete it/);
    expect(HISTORY_DISCLOSURE_RECOVERY).toMatch(/recovery history/);
    expect(HISTORY_DISCLOSURE_RECOVERY).toMatch(/about 30 days/);
    expect(HISTORY_DISCLOSURE_DELETE).toMatch(/Delete history in my account/);
  });

  it('never suggests end-to-end protection', () => {
    for (const p of HISTORY_DISCLOSURE_POINTS) expect(p).not.toMatch(/\bend-to-end encrypted\b(?<!not end-to-end encrypted)/);
  });
});

describe('delete confirmations', () => {
  it('each says what a vendor already read cannot be recalled', () => {
    expect(HISTORY_DELETE_CONFIRM_MESSAGE).toMatch(/already read cannot be recalled/);
    expect(THREAD_DELETE_CONFIRM_MESSAGE).toMatch(/already read cannot be recalled/);
    expect(THREAD_CLEAR_CONFIRM_MESSAGE).toMatch(/already read cannot be recalled/);
  });
});

describe('kept size', () => {
  it('formats in decimal units, one decimal below 10', () => {
    expect(formatKeptBytes(0)).toBe('0 B');
    expect(formatKeptBytes(999)).toBe('999 B');
    expect(formatKeptBytes(1_500)).toBe('1.5 KB');
    expect(formatKeptBytes(12_400_000)).toBe('12 MB');
    expect(formatKeptBytes(1_000_000_000)).toBe('1 GB');
    expect(formatKeptBytes(-5)).toBe('0 B');
    expect(formatKeptBytes(Number.NaN)).toBe('0 B');
    expect(formatKeptOfQuota(12_400_000, 1_000_000_000)).toBe('12 MB of 1 GB');
  });
});
