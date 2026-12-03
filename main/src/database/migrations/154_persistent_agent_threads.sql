-- Migration 154: agent threads — the local copy of the account's thread log (additive only).
--
-- persistent_agent_threads         one row per thread this machine knows (a home thread's id is its agent's id;
--                                  any other is th_ + 26 base32). The relay's summary fields are mirrored as
--                                  given; synced_seq / synced_deliveries_head are how far THIS machine has
--                                  fetched (a summary that differs triggers a thread sync, only for a thread
--                                  opened here). A thread deleted elsewhere keeps its row with deleted_at set,
--                                  so a pending post in it keeps its text and its reason.
-- persistent_agent_thread_members  current members; agent_id has NO foreign key (a member can arrive before its
--                                  agent row, e.g. an agent created on another machine)
-- persistent_agent_thread_messages every record this machine has fetched, its own pending posts and (after the
--                                  cut-over) the pre-thread messages, ordered by (band, order_key):
--                                  band 0 = pre-cut-over rows in their old order, band 1 = sequenced records
--                                  (order_key = seq), band 2 = pending posts in insert order. Unique on
--                                  (thread_id, epoch, seq) where sequenced, on record_id, and on
--                                  (thread_id, client_op_id). A pending post is promoted in place (same id).
-- persistent_agent_deliveries      one record going to one member, keyed (record_id, agent_id); NO foreign key
--                                  to messages (deliveries can arrive before their record is paged in)
-- persistent_agent_feed_state      per (origin, account_id): feed cursor, epoch and the account state
-- persistent_agent_thread_ranges   which seq ranges of a thread this machine holds, and the closed gaps a page
--                                  reported (deleted | expired | unreadable)
-- persistent_agent_delete_ledger   the bounded deletes this machine issued, with the bound the server first
--                                  accepted, re-sent with that bound after a server restore
--
-- persistent_agents gains account_id, origin, relay_generation, directory_state, directory_error and
-- registered_at by ALTER TABLE ADD COLUMN;
-- the table is NOT rebuilt (a rebuild would cascade into every child table) and handle keeps its machine-wide
-- uniqueness (it is the cf/<handle>/ branch prefix). persistent_agent_connections gains bind_state (the
-- connection's cut-over state as the relay reports it; NULL until reported).
--
-- Safe on a release build and with the feature off: only the agent-thread workers read or write these tables,
-- and they run only while the feature runs; the one backfill touches only existing agent rows. Every write goes through
-- the persistent-agents store (orchestrator/persistentAgents/store/). Enums are code-validated (protocol
-- enums in shared/types/relayProtocol.ts): NO CHECK constraints (migration-123 lesson). Timestamps are
-- ISO-8601 text written by the app (Date#toISOString; relay epoch-ms times are converted on write) — no
-- datetime('now') defaults.
--
-- Not mirrored into schema.sql, same as 151: the tables, and the columns added to 151's tables, reach both
-- parity paths through the migrations alone. IF NOT EXISTS everywhere and a WHERE-guarded backfill, because
-- the ledger tracks by filename — a renumbered file re-applies wholesale (the ALTERs then hit the tolerated
-- "duplicate column name").

CREATE TABLE IF NOT EXISTS persistent_agent_threads (
  id                      TEXT PRIMARY KEY,
  account_id              TEXT,                   -- the cloud account this thread belongs to
  origin                  TEXT,                   -- the cloud origin of that account
  is_home                 INTEGER NOT NULL DEFAULT 0,
  home_agent_id           TEXT,                   -- set on a home thread (= id)
  title                   TEXT,                   -- NULL on a home thread (views use the agent's name)
  archived                INTEGER NOT NULL DEFAULT 0,
  deleting                INTEGER NOT NULL DEFAULT 0,
  head_epoch              INTEGER,                -- newest record's position (NULL = empty thread)
  head_seq                INTEGER,
  head_at                 TEXT,
  deliveries_head         INTEGER NOT NULL DEFAULT 0,  -- relay change_seq of the newest delivery change
  synced_seq              INTEGER NOT NULL DEFAULT 0,  -- records fetched through this seq (thread sync resume)
  synced_deliveries_head  INTEGER NOT NULL DEFAULT 0,  -- deliveries fetched through this change_seq
  cleared_through_epoch   INTEGER,                -- highest delete bound applied (compared in write order)
  cleared_through_seq     INTEGER,
  epoch_starts_json       TEXT,                   -- ThreadEpochStart[]
  read_through_epoch      INTEGER,                -- account-level read marker
  read_through_seq        INTEGER,
  unread_count            INTEGER NOT NULL DEFAULT 0,
  round                   INTEGER NOT NULL DEFAULT 0,
  auto_used               INTEGER NOT NULL DEFAULT 0,
  turn_limit              INTEGER,
  paused                  INTEGER NOT NULL DEFAULT 0,
  held_count              INTEGER NOT NULL DEFAULT 0,
  opened_at               TEXT,                   -- first opened on this machine: only then are bodies synced
  not_in_account          INTEGER NOT NULL DEFAULT 0,  -- kept after a server restore, missing from the account
  deleted_at              TEXT,                   -- deleted (everywhere) per the relay; the row is kept
  relay_created_at        TEXT,
  created_at              TEXT NOT NULL,
  updated_at              TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pat_account
  ON persistent_agent_threads(origin, account_id, head_at);
CREATE INDEX IF NOT EXISTS idx_pat_home
  ON persistent_agent_threads(home_agent_id) WHERE home_agent_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS persistent_agent_thread_members (
  thread_id  TEXT NOT NULL REFERENCES persistent_agent_threads(id) ON DELETE CASCADE,
  agent_id   TEXT NOT NULL,                       -- no FK: the agent row may not exist yet
  joined_seq INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (thread_id, agent_id)
);
CREATE INDEX IF NOT EXISTS idx_patm_agent ON persistent_agent_thread_members(agent_id);

CREATE TABLE IF NOT EXISTS persistent_agent_thread_messages (
  id                     TEXT PRIMARY KEY,        -- local id (a pending post keeps it when promoted)
  thread_id              TEXT NOT NULL REFERENCES persistent_agent_threads(id) ON DELETE CASCADE,
  account_id             TEXT,
  origin                 TEXT,
  band                   INTEGER NOT NULL,        -- 0 pre-cut-over | 1 sequenced | 2 pending post
  order_key              INTEGER NOT NULL,        -- band 0: old order; band 1: seq; band 2: insert order
  record_id              TEXT,                    -- relay record id (rec_…) once sequenced
  client_op_id           TEXT,                    -- the writing client's id (own posts; imports keep the v1 id)
  epoch                  INTEGER,                 -- position, once sequenced
  seq                    INTEGER,
  record_kind            TEXT NOT NULL,           -- message | delivery_report | system
  sender_kind            TEXT NOT NULL,           -- user | agent | system
  sender_agent_id        TEXT,
  addressed_all          INTEGER NOT NULL DEFAULT 0,
  addressed_json         TEXT,                    -- agent ids addressed
  mentions_json          TEXT,                    -- agent ids a pending post mentions
  body                   TEXT NOT NULL,
  links_json             TEXT,                    -- string[] (validated)
  system_json            TEXT,                    -- the typed system payload (record_kind = system)
  delivery_json          TEXT,                    -- the delivery report hint (record_kind = delivery_report)
  moved_json             TEXT,                    -- set on a record moved here by the user
  imported_from          TEXT,                    -- v1 envelope id a cut-over import came from
  quota_fallback         INTEGER NOT NULL DEFAULT 0,
  at                     TEXT,                    -- the record's time (relay clock)
  expires_at             TEXT,                    -- NULL = kept until deleted
  post_state             TEXT,                    -- own posts only: pending | posted | failed | outcome_unknown
  post_attempts          INTEGER NOT NULL DEFAULT 0,
  next_attempt_at        TEXT,
  last_error             TEXT,
  attempted_epoch        INTEGER,                 -- the account epoch of a pending post's first attempt
  not_in_account         INTEGER NOT NULL DEFAULT 0,  -- left behind by a server restore
  legacy_direction       TEXT,                    -- band 0 only: in | out | local
  legacy_author          TEXT,                    -- band 0 only: user | agent | relay | local
  legacy_kind            TEXT,                    -- band 0 only: text | brief | delivery_report | system
  legacy_connection_id   TEXT,
  legacy_send_state      TEXT,
  legacy_remote_event_id TEXT,                    -- band 0 only: the v1 envelope id (matches imported_from)
  legacy_sent_at         TEXT,                    -- band 0 only: the old row's send marks, kept so a copied
  legacy_picked_up_at    TEXT,                    --   message still reads "Picked up" / "Accepted" / "Declined"
  legacy_remote_ack      TEXT,                    --   acked | declined
  legacy_remote_ack_at   TEXT,
  is_probe               INTEGER NOT NULL DEFAULT 0,
  read_at                TEXT,                    -- band 0 only: local read mark
  created_at             TEXT NOT NULL,
  updated_at             TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_patmsg_position
  ON persistent_agent_thread_messages(thread_id, epoch, seq) WHERE seq IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_patmsg_record
  ON persistent_agent_thread_messages(record_id) WHERE record_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_patmsg_client_op
  ON persistent_agent_thread_messages(thread_id, client_op_id) WHERE client_op_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_patmsg_order
  ON persistent_agent_thread_messages(thread_id, band, order_key);
CREATE INDEX IF NOT EXISTS idx_patmsg_post
  ON persistent_agent_thread_messages(post_state, next_attempt_at) WHERE post_state IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_patmsg_imported
  ON persistent_agent_thread_messages(imported_from) WHERE imported_from IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_patmsg_legacy_event
  ON persistent_agent_thread_messages(legacy_remote_event_id) WHERE legacy_remote_event_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS persistent_agent_deliveries (
  record_id  TEXT NOT NULL,                       -- no FK to messages
  agent_id   TEXT NOT NULL,
  thread_id  TEXT NOT NULL REFERENCES persistent_agent_threads(id) ON DELETE CASCADE,
  state      TEXT NOT NULL,                       -- protocol delivery state; moves forward only
  reason     TEXT,                                -- skip reason when state = skipped
  addressed  INTEGER NOT NULL DEFAULT 0,
  at         TEXT,                                -- when the state last changed (relay clock)
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (record_id, agent_id)
);
CREATE INDEX IF NOT EXISTS idx_pad_thread ON persistent_agent_deliveries(thread_id);

CREATE TABLE IF NOT EXISTS persistent_agent_feed_state (
  origin             TEXT NOT NULL,
  account_id         TEXT NOT NULL,
  epoch              INTEGER,                     -- account epoch (= server recovery generation)
  cursor             TEXT,                        -- encoded feed cursor; NULL = take a snapshot
  threads_enabled    INTEGER NOT NULL DEFAULT 0,
  history            TEXT,                        -- off | on
  history_generation INTEGER,
  kept_bytes         INTEGER,
  quota_bytes        INTEGER,
  history_full       INTEGER NOT NULL DEFAULT 0,
  store_full         INTEGER NOT NULL DEFAULT 0,
  user_display_name  TEXT,
  snapshot_at        TEXT,
  last_feed_at       TEXT,
  last_error         TEXT,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  PRIMARY KEY (origin, account_id)
);

CREATE TABLE IF NOT EXISTS persistent_agent_thread_ranges (
  thread_id  TEXT NOT NULL REFERENCES persistent_agent_threads(id) ON DELETE CASCADE,
  epoch      INTEGER NOT NULL,                    -- the account epoch the range was fetched under
  from_seq   INTEGER NOT NULL,
  to_seq     INTEGER NOT NULL,
  kind       TEXT NOT NULL,                       -- held | gap
  reason     TEXT,                                -- gaps: deleted | expired | unreadable
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (thread_id, epoch, from_seq)
);

CREATE TABLE IF NOT EXISTS persistent_agent_delete_ledger (
  op_id              TEXT PRIMARY KEY,
  origin             TEXT NOT NULL,
  account_id         TEXT NOT NULL,
  kind               TEXT NOT NULL,               -- clear_thread | delete_thread | delete_history
  thread_id          TEXT,                        -- no FK: the ledger outlives the thread row
  through_epoch      INTEGER,                     -- the accepted bound (clear/delete a thread)
  through_seq        INTEGER,
  history_generation INTEGER,                     -- the accepted bound (delete history)
  state              TEXT NOT NULL,               -- unsent | pending | done
  attempts           INTEGER NOT NULL DEFAULT 0,
  last_error         TEXT,
  accepted_at        TEXT,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_padl_account ON persistent_agent_delete_ledger(origin, account_id, state);

ALTER TABLE persistent_agents ADD COLUMN account_id TEXT;
ALTER TABLE persistent_agents ADD COLUMN origin TEXT;
ALTER TABLE persistent_agents ADD COLUMN relay_generation INTEGER;
ALTER TABLE persistent_agents ADD COLUMN directory_state TEXT NOT NULL DEFAULT 'local';  -- local | registered | handle_conflict | adopted
ALTER TABLE persistent_agents ADD COLUMN directory_error TEXT;   -- the account directory's last refusal or conflict message
ALTER TABLE persistent_agents ADD COLUMN registered_at TEXT;     -- when the account directory first accepted this agent
CREATE INDEX IF NOT EXISTS idx_pa_account ON persistent_agents(origin, account_id);

ALTER TABLE persistent_agent_connections ADD COLUMN bind_state TEXT;  -- unbound | importing | bound

-- Stamp each agent with the account and origin of its current connection (remote_json carries both for a
-- Bridge connection). Guarded: only rows not yet stamped, only when both values are present; CASE keeps
-- json_extract away from a remote_json that is not valid JSON. An agent with no readable stamp stays NULL
-- (unassigned).
UPDATE persistent_agents
   SET account_id = (SELECT CASE WHEN json_valid(c.remote_json) THEN json_extract(c.remote_json, '$.accountId') END
                       FROM persistent_agent_connections c
                      WHERE c.agent_id = persistent_agents.id AND c.is_current = 1),
       origin     = (SELECT CASE WHEN json_valid(c.remote_json) THEN json_extract(c.remote_json, '$.origin') END
                       FROM persistent_agent_connections c
                      WHERE c.agent_id = persistent_agents.id AND c.is_current = 1)
 WHERE account_id IS NULL
   AND EXISTS (SELECT 1 FROM persistent_agent_connections c
                WHERE c.agent_id = persistent_agents.id AND c.is_current = 1
                  AND (CASE WHEN json_valid(c.remote_json)
                            THEN json_type(c.remote_json, '$.accountId') = 'text'
                             AND json_type(c.remote_json, '$.origin') = 'text'
                             AND json_extract(c.remote_json, '$.accountId') != ''
                             AND json_extract(c.remote_json, '$.origin') != ''
                            ELSE 0 END));
