/**
 * Copy for Settings → Integrations → "Keep history in your account". Every string here is a pinned constant
 * (historyCopy.test.ts): the disclosure in the enable dialog is what the owner approved point by point, so a
 * wording change has to be a deliberate edit of this file AND of the test, and raises HISTORY_DISCLOSURE_VERSION in
 * shared/types/persistentAgents.ts. The dialog acknowledges HISTORY_DISCLOSURE_TEXT_VERSION, the version of the text
 * defined here, never a number echoed back from main; the test pins the version and the points as one pair, so the
 * text cannot change without the version changing too.
 *
 * DRAFT: the exact words are still for the owner to review. The points they must cover are what is kept, where,
 * how it is protected (and that it is not end-to-end encrypted), how long, how to delete it, and that thread titles
 * and membership are held whatever the setting.
 */

import { HISTORY_DISCLOSURE_VERSION } from '../../../../../shared/types/persistentAgents';

export const HISTORY_SECTION_TITLE = 'Thread history';
export const HISTORY_SECTION_DESCRIPTION =
  "Messages in your threads reach your other computers through your account. With history off, each new message is held for 7 days and then removed. Thread titles and who is in each thread stay on cyboflow's servers for as long as the thread exists, whatever this setting.";

/** Said in every delete confirmation: what a delete removes can outlive it for a while in the provider's recovery copies. */
export const DELETE_RECOVERY_NOTE =
  "Deleted data can remain in recovery copies kept by Cloudflare, cyboflow's storage provider, still encrypted, for about 30 days.";

export const HISTORY_SWITCH_LABEL = 'Keep history in my account';
export const HISTORY_SWITCH_HELP_OFF =
  'Off. New messages are removed from your account after 7 days. History already kept stays until you delete it.';
export const HISTORY_SWITCH_HELP_ON = 'On. Messages written from now on are kept until you delete them.';
export const HISTORY_SWITCH_UNKNOWN = "Waiting for your account's history setting.";
export const HISTORY_NOT_ENTITLED_REASON = "Bridge isn't enabled for your account";
export const HISTORY_STORE_FULL_NOTE = 'Your account is full. New messages are refused until you delete some history.';
export const HISTORY_FULL_LABEL = 'History full';
export const HISTORY_FULL_NOTE =
  'The kept history is at its limit. New messages are still delivered, but each is removed after 7 days.';

export const HISTORY_DELETE_BUTTON = 'Delete history in my account';
export const HISTORY_DELETE_PENDING = 'Deleting…';
export const HISTORY_DELETE_PENDING_NOTE = 'Deleting history in your account. This can take a moment.';
export const HISTORY_DELETE_REFUSED_NOTE = 'cyboflow cloud refused the delete. Nothing was deleted.';
export const HISTORY_DELETE_DONE_NOTE = 'History deleted in your account.';

/** The confirmation for "Delete history in my account". */
export const HISTORY_DELETE_CONFIRM_TITLE = 'Delete history in your account?';
export const HISTORY_DELETE_CONFIRM_MESSAGE =
  `This deletes every message in every thread from your account, kept or not, and your other computers drop them when they next connect. Threads and their members stay. What an agent has already read cannot be recalled. ${DELETE_RECOVERY_NOTE}`;
export const HISTORY_DELETE_CONFIRM_BUTTON = 'Delete history';

/** The disclosure version of the text below: what the enable dialog acknowledges when the user confirms it. */
export const HISTORY_DISCLOSURE_TEXT_VERSION: number = HISTORY_DISCLOSURE_VERSION;

/** The enable dialog. The seven points are separate constants so each can be pinned and none dropped quietly. */
export const HISTORY_ENABLE_TITLE = 'Keep history in your account?';
export const HISTORY_ENABLE_INTRO = 'Read this before you turn it on.';
export const HISTORY_DISCLOSURE_KEPT =
  'What is kept: every message and link in every thread, from now on. Messages written earlier are not added.';
export const HISTORY_DISCLOSURE_WHERE =
  "Where: on cyboflow's servers, which run on Cloudflare.";
export const HISTORY_DISCLOSURE_ENCRYPTION =
  "How it is protected: it is encrypted in storage with a key cyboflow's service holds, and the running service can read it. It is not end-to-end encrypted, so cyboflow's operator and Cloudflare can reach it.";
export const HISTORY_DISCLOSURE_HOW_LONG =
  'How long: until you delete it. Kept history has a size limit, shown in Settings; once it is reached, new messages are removed after 7 days. With this off, new messages are removed after 7 days.';
export const HISTORY_DISCLOSURE_RECOVERY =
  "Deleted data can stay in Cloudflare's recovery history, still encrypted, for about 30 days.";
export const HISTORY_DISCLOSURE_DELETE =
  'How to delete: delete one thread from its menu, or choose Delete history in my account in Settings. Turning this off does not delete what is already kept.';
export const HISTORY_DISCLOSURE_TITLES =
  "Whatever this setting: thread titles and who is in each thread stay on cyboflow's servers for as long as the thread exists. Deleting history leaves them; deleting the thread removes them.";

/** The disclosure in the order the dialog shows it. */
export const HISTORY_DISCLOSURE_POINTS: readonly string[] = [
  HISTORY_DISCLOSURE_KEPT,
  HISTORY_DISCLOSURE_WHERE,
  HISTORY_DISCLOSURE_ENCRYPTION,
  HISTORY_DISCLOSURE_HOW_LONG,
  HISTORY_DISCLOSURE_RECOVERY,
  HISTORY_DISCLOSURE_DELETE,
  HISTORY_DISCLOSURE_TITLES,
];
export const HISTORY_ENABLE_CONFIRM = 'Keep history';
export const HISTORY_ENABLE_CANCEL = 'Cancel';

/** The confirmations of the thread menu: what a vendor already read cannot be recalled. */
export const THREAD_DELETE_CONFIRM_TITLE = 'Delete this thread everywhere?';
export const THREAD_DELETE_CONFIRM_MESSAGE =
  `This deletes the thread and its messages from your account and from every computer signed in to it. What an agent's vendor has already read cannot be recalled. ${DELETE_RECOVERY_NOTE}`;
export const THREAD_DELETE_CONFIRM_BUTTON = 'Delete everywhere';
export const THREAD_CLEAR_CONFIRM_TITLE = 'Clear this thread everywhere?';
export const THREAD_CLEAR_CONFIRM_MESSAGE =
  `This clears the conversation from your account and from every computer signed in to it. The agent stays. What its vendor has already read cannot be recalled. ${DELETE_RECOVERY_NOTE}`;
export const THREAD_CLEAR_CONFIRM_BUTTON = 'Clear everywhere';

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const;

/** 1,234,000 -> "1.2 MB"; 1,000,000,000 -> "1 GB" (decimal units, one decimal below 10, none above). */
export function formatKeptBytes(bytes: number): string {
  const n = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  let i = 0;
  let value = n;
  while (value >= 1000 && i < UNITS.length - 1) {
    value /= 1000;
    i += 1;
  }
  const text = i > 0 && value < 10 ? String(Math.round(value * 10) / 10) : String(Math.round(value));
  return `${text} ${UNITS[i]}`;
}

/** "12 MB of 1 GB". */
export function formatKeptOfQuota(keptBytes: number, quotaBytes: number): string {
  return `${formatKeptBytes(keptBytes)} of ${formatKeptBytes(quotaBytes)}`;
}
