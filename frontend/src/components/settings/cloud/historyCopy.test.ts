/** The enable dialog's disclosure and the thread-menu confirmations are pinned: a wording change is deliberate. */
import { describe, it, expect } from 'vitest';
import { HISTORY_DISCLOSURE_VERSION } from '../../../../../shared/types/persistentAgents';
import {
  DELETE_RECOVERY_NOTE,
  HISTORY_DELETE_CONFIRM_MESSAGE,
  HISTORY_DISCLOSURE_POINTS,
  HISTORY_DISCLOSURE_DELETE,
  HISTORY_DISCLOSURE_ENCRYPTION,
  HISTORY_DISCLOSURE_HOW_LONG,
  HISTORY_DISCLOSURE_KEPT,
  HISTORY_DISCLOSURE_RECOVERY,
  HISTORY_DISCLOSURE_TEXT_VERSION,
  HISTORY_DISCLOSURE_TITLES,
  HISTORY_DISCLOSURE_WHERE,
  HISTORY_SECTION_DESCRIPTION,
  HISTORY_SWITCH_HELP_OFF,
  HISTORY_SWITCH_HELP_ON,
  THREAD_CLEAR_CONFIRM_MESSAGE,
  THREAD_DELETE_CONFIRM_MESSAGE,
  formatKeptBytes,
  formatKeptOfQuota,
} from './historyCopy';

describe('history disclosure (draft text, pinned)', () => {
  it('says exactly this, in this order, as version 3 of the disclosure', () => {
    // The version and the text are pinned as one pair: changing a point fails here until both the version (in
    // shared/types/persistentAgents.ts) and this test are updated, so users who acknowledged the old text are asked again.
    expect({ version: HISTORY_DISCLOSURE_VERSION, points: HISTORY_DISCLOSURE_POINTS }).toEqual({ version: 3, points: [
      'What is kept: every message and link in every thread, from now on. Messages written earlier are not added.',
      "Where: on cyboflow's servers, which run on Cloudflare.",
      "How it is protected: it is encrypted in storage with a key cyboflow's service holds, and the running service can read it. It is not end-to-end encrypted, so cyboflow's operator and Cloudflare can reach it.",
      'How long: until you delete it. Kept history has a size limit, shown in Settings; once it is reached, new messages are removed after 7 days. With this off, new messages are removed after 7 days.',
      "Deleted data can stay in Cloudflare's recovery history, still encrypted, for about 30 days.",
      'How to delete: delete one thread from its menu, or choose Delete history in my account in Settings. Turning this off does not delete what is already kept.',
      "Whatever this setting: thread titles and who is in each thread stay on cyboflow's servers for as long as the thread exists. Deleting history leaves them; deleting the thread removes them.",
    ] });
  });

  it('the dialog acknowledges the version of this text', () => {
    expect(HISTORY_DISCLOSURE_TEXT_VERSION).toBe(HISTORY_DISCLOSURE_VERSION);
  });

  it('covers each point the disclosure must make, so none can be dropped quietly', () => {
    expect(HISTORY_DISCLOSURE_KEPT).toMatch(/every message and link in every thread, from now on/);
    expect(HISTORY_DISCLOSURE_WHERE).toMatch(/cyboflow's servers.*Cloudflare/);
    expect(HISTORY_DISCLOSURE_ENCRYPTION).toMatch(/encrypted in storage with a key cyboflow's service holds/);
    expect(HISTORY_DISCLOSURE_ENCRYPTION).toMatch(/running service can read it/);
    expect(HISTORY_DISCLOSURE_ENCRYPTION).toMatch(/not end-to-end encrypted/);
    expect(HISTORY_DISCLOSURE_HOW_LONG).toMatch(/until you delete it/);
    // The kept quota: past it, a new message gets the 7-day expiry even with the option on.
    expect(HISTORY_DISCLOSURE_HOW_LONG).toMatch(/size limit.*once it is reached, new messages are removed after 7 days/);
    expect(HISTORY_DISCLOSURE_RECOVERY).toMatch(/recovery history/);
    expect(HISTORY_DISCLOSURE_RECOVERY).toMatch(/about 30 days/);
    expect(HISTORY_DISCLOSURE_DELETE).toMatch(/Delete history in my account/);
    // Titles and membership are held whatever the history setting, for as long as the thread exists.
    expect(HISTORY_DISCLOSURE_TITLES).toMatch(/Whatever this setting: thread titles and who is in each thread stay on cyboflow's servers for as long as the thread exists/);
  });

  it('never suggests end-to-end protection', () => {
    for (const p of HISTORY_DISCLOSURE_POINTS) expect(p).not.toMatch(/\bend-to-end encrypted\b(?<!not end-to-end encrypted)/);
  });
});

describe('switch help (draft text, pinned)', () => {
  it('says what each setting does to the history the account holds', () => {
    expect(HISTORY_SECTION_DESCRIPTION).toBe(
      "Messages in your threads reach your other computers through your account. With history off, each new message is held for 7 days and then removed. Thread titles and who is in each thread stay on cyboflow's servers for as long as the thread exists, whatever this setting.",
    );
    expect(HISTORY_SWITCH_HELP_ON).toBe('On. Messages written from now on are kept until you delete them.');
    expect(HISTORY_SWITCH_HELP_OFF).toBe(
      'Off. New messages are removed from your account after 7 days. History already kept stays until you delete it.',
    );
  });

  it('never tells a user with history off that what is already kept goes away by itself', () => {
    // Turning the option off leaves kept history in place until it is deleted; only new messages expire.
    expect(HISTORY_SWITCH_HELP_OFF).toMatch(/^Off\. New messages are removed/);
    expect(HISTORY_SWITCH_HELP_OFF).toMatch(/already kept stays until you delete it/);
    expect(HISTORY_SECTION_DESCRIPTION).toMatch(/each new message is held for 7 days/);
  });
});

describe('delete confirmations (draft text, pinned)', () => {
  it('each says what a vendor already read cannot be recalled', () => {
    expect(HISTORY_DELETE_CONFIRM_MESSAGE).toMatch(/already read cannot be recalled/);
    expect(THREAD_DELETE_CONFIRM_MESSAGE).toMatch(/already read cannot be recalled/);
    expect(THREAD_CLEAR_CONFIRM_MESSAGE).toMatch(/already read cannot be recalled/);
  });

  it('each says deleted data can remain in the storage provider\'s recovery copies for about 30 days', () => {
    const recovery = "Deleted data can remain in recovery copies kept by Cloudflare, cyboflow's storage provider, still encrypted, for about 30 days.";
    expect(DELETE_RECOVERY_NOTE).toBe(recovery);
    expect(HISTORY_DELETE_CONFIRM_MESSAGE).toBe(
      `This deletes every message in every thread from your account, kept or not, and your other computers drop them when they next connect. Threads and their members stay. What an agent has already read cannot be recalled. ${recovery}`,
    );
    expect(THREAD_DELETE_CONFIRM_MESSAGE).toBe(
      `This deletes the thread and its messages from your account and from every computer signed in to it. What an agent's vendor has already read cannot be recalled. ${recovery}`,
    );
    expect(THREAD_CLEAR_CONFIRM_MESSAGE).toBe(
      `This clears the conversation from your account and from every computer signed in to it. The agent stays. What its vendor has already read cannot be recalled. ${recovery}`,
    );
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
