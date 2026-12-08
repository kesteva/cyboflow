# Database backup & restore

cyboflow keeps daily snapshots of `sessions.db` so a corrupted live database is
never total loss. This document is the recovery procedure — **read it before
copying a backup over `sessions.db`, because that alone is not a complete
restore.**

## Where things live

Everything sits beside the live database, in the cyboflow data directory
(`~/.cyboflow`, or `~/.cyboflow_dev` for a dev build):

```
sessions.db                                  the live database
backups/
  sessions-2026-08-28.db                     daily snapshot, 7-day retention
  sessions-2026-08-27.db
  ...
  raw-events/
    CURRENT                                  which lineage is being appended to
    lineage-0001/
      raw-events-1-51234.db                  immutable shards of raw_events
      raw-events-51235-93011.db
      ...
```

## Why a backup is two files, not one

`raw_events` is roughly 80% of `sessions.db`. Copying it into all seven retained
dailies is what made the backups directory an order of magnitude larger than the
database it protects. It is also **not** disposable data: `raw_events` is the
source of truth for reconstructed chat history (no separate messages table
exists), the context-usage view, the run inspector, and Insights.

So it is stored **once**. The table is append-only with an `AUTOINCREMENT` id, so
each daily pass appends the rows above the previous high-water mark to a new
immutable shard, and the daily snapshot carries none of them. Fidelity is
unchanged — but a daily backup on its own has an **empty `raw_events` table**.

> **The trap:** copying `sessions-2026-08-28.db` over `sessions.db` produces an
> app that starts perfectly and shows **zero conversation history**. Use the
> restore command below instead.

Stripped backups are self-identifying: they carry a `raw_events_archive` table
naming the lineage and watermark they were cut at. If that table is present, the
backup needs a restore.

## Restoring

With the app **closed**:

```bash
pnpm restore-backup ~/.cyboflow/backups/sessions-2026-08-28.db
```

This never modifies the backup — it writes `sessions-2026-08-28.restored.db`
beside it. Check the summary it prints, then move that file into place as
`sessions.db`.

Options:

- `--deltas <dir>` — the shard store, if it is not the `raw-events` directory
  beside the backup.
- `--out <path>` — where to write the restored database.

It requires a built main process (`pnpm build:main`). If it fails on
`NODE_MODULE_VERSION`, run `node scripts/ensure-sqlite-abi.mjs host` — see
`docs/ARCHITECTURE.md` → "The better-sqlite3 ABI ping-pong".

The restore **validates the archive before it writes anything** and refuses on a
missing, corrupt, or short shard set, leaving no output file. A refusal is
deliberate: a partial restore looks like a recovered database and simply reads as
though history ended early, which is far worse than a clear failure.

## Secrets do not restore across machines

Secrets stored with the operating system keychain (Electron `safeStorage`) are bound to the machine and OS
user that wrote them. That covers the ciphertext in `tracker_connections`, `vendor_credentials` and
`cloud_account`. A backup restored on another machine (or under another OS user) still contains those rows,
but they cannot be decrypted there:

- **Tracker keys** must be re-entered.
- **Vendor keys** (agent API keys) must be rotated: Settings → Integrations → Agent API keys → Rotate.
- **cyboflow cloud** shows that your saved sign-in "can't be read". On the same machine after a keychain
  reset, press **Try again**. On a new device, press **Sign in again**, then revoke the old device on the
  account's Devices page.

Each data directory (`~/.cyboflow`, `~/.cyboflow_dev`, or a `CYBOFLOW_DIR` override) keeps its own cloud
sign-in and its own keychain entry, so each one registers as its own device.

## Agent threads and cyboflow cloud

Agent threads (dev builds, Agents & Environments) are kept by cyboflow cloud for the signed-in account;
`sessions.db` holds this computer's copy (the `persistent_agent_thread*`, `persistent_agent_deliveries`,
`persistent_agent_feed_state` and `persistent_agent_delete_ledger` tables). What that means for a restore:

- **The local copy is the only long-lived copy of most messages.** With the account's history option off (the
  default), cyboflow cloud holds a message for 7 days after it was written; with it on, messages written from
  then on are kept until deleted. Anything older is only in the `sessions.db` of the computers that fetched it,
  and in their daily backups. The local copy is never pruned.
- **Kept history is not in a local backup** unless this computer fetched it: a thread's records are synced to a
  computer once the thread was opened there, and older pages only on request. Restoring a backup does not bring
  back what was never fetched; it comes back from cyboflow cloud (while the account still holds it) as the
  thread is read again.
- **Restoring `sessions.db` on one computer is safe for the account.** The restored copy reads the account's
  feed on from the cursor in the backup (or takes a new snapshot when that cursor is too old) and reconciles
  by record id: records it already holds are matched, nothing is duplicated, and nothing is uploaded from the
  backup. A post that was still pending in the backup is sent under its original id, so while cyboflow cloud
  still remembers that id (at least 8 days) it answers with the record it already has if that post had
  landed. Deletes issued after the backup was taken are applied from the account (a deleted thread disappears,
  a cleared thread loses the cleared records).
- **Restoring an older backup can re-send deletes, never widen them.** The backup's delete ledger may hold
  deletes that had finished; each is sent with the bound cyboflow cloud first accepted, so it can never erase
  anything written after that delete.
- **If cyboflow cloud itself was restored** (the account's epoch changed), each computer takes a new snapshot.
  Records it holds that the account no longer has stay, marked "not in your account"; a post attempted before
  that point shows "outcome unknown" with Resend and is never re-sent on its own. Nothing is re-uploaded.
- **There is no rollback to an older build.** Migration 157 copied the pre-thread message table into home
  threads and dropped it in the same file, so a build from before agent threads cannot read the data. The
  daily `sessions.db` backup taken before the upgrade is the way back; restore it only together with the build
  that wrote it.
- **Signing in as another account** leaves the first account's threads and pending posts in place and paused;
  nothing is sent under the other account. The same holds for a backup restored while another account is signed
  in.

## Lineages

A restore rewinds the id space: the recovered database starts issuing ids the
archive already holds rows for, from the timeline that was just discarded. If the
archive kept appending across that boundary, the post-restore events would be
stripped from later backups and the discarded rows replayed in their place.

So the store is partitioned. Every pass checks whether the database it is
archiving is still a continuation of `CURRENT` — primarily via the
`raw_events_archive` marker a recovered database carries with it. When it is not,
a fresh `lineage-NNNN` is minted and archiving restarts from id 1. **Old lineages
are never appended to and never deleted**, because backups taken against them
still need them. Each backup names its own lineage, so a restore can never reach
into a sibling timeline.

Seeing more than one lineage directory is normal after a recovery. Deleting one
permanently destroys the history of every backup that points at it.

## Retention

The seven-day window applies **only** to the `sessions-*.db` dailies, which are
redundant with each other. Shards are exempt — they are the only copy of that
history outside the live database, so pruning them would lose it outright.

The archive therefore grows at the rate `raw_events` grows, in one copy rather
than seven. If it ever needs bounding, that is a retention policy on the live
table (which would shrink the live database too), not a change to the shard
store.

## Failure behaviour

The daily pass fails **closed**. If archiving, integrity validation, or
compaction fails for any reason, the half-processed file is discarded and a plain
**unprocessed full copy** is published in its place, logged as `UNPROCESSED full
daily backup`. An oversized backup is a complete backup; a silently-wrong one is
not. Those backups need no restore step — they carry their own rows, and the
restore command will tell you so and do nothing.
