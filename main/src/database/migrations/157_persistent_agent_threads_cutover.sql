-- Migration 157: agent threads cut-over — copy the pre-thread messages into each agent's home thread, then drop
-- the pre-thread message table.
--
-- NO ROLLBACK to an older build: after this file the protocol-1 message table is gone, and a build from before
-- the agent-thread cut-over cannot run on this database. Recovery is the daily sessions.db backup
-- (docs/BACKUP-RESTORE.md).
--
-- 1. CREATE TABLE IF NOT EXISTS persistent_agent_messages with 151's columns, so the copy below always has a
--    source. On a replay (a renumbered file, a wiped ledger) the table was already dropped: it is created empty
--    here, nothing is copied, and it is dropped again in step 5.
-- 2. One home thread per agent (thread id = agent id), stamped with the agent's account and origin, and its one
--    member row. INSERT OR IGNORE: an agent created after 154 already has one.
-- 3. Every message copied into its agent's home thread with its order frozen: band 0 (pre-cut-over), order_key =
--    its rank by (created_at, rowid) within the agent. Each row is stamped from the connection that carried it:
--    the account and origin of that connection's remote_json when they are the agent's own; a row whose
--    connection belongs to another account, or to none that can be established, stays local and unassigned
--    (account_id and origin NULL). Outbound rows keep their id as client_op_id (it is their protocol-1 envelope
--    id, the id a cut-over import or a re-post names them by); every row keeps its envelope id in
--    legacy_remote_event_id (imports name it in importedFrom). Outbound send states are mapped explicitly:
--      creating, in_flight -> ambiguous (it may or may not have reached the mailbox; the cut-over checks it)
--      queued (not a probe) -> a pending post (band 2, step 4) whose clientOpId is its old id
--      queued probe        -> failed (a probe is not re-sent as a thread post)
--      sent, on_bridge     -> kept: the row is awaiting import (the bind imports it and the import matches it)
--      failed, withdrawn   -> kept: terminal
--      ambiguous           -> kept
-- 4. The queued, non-probe outbound rows become pending posts at the bottom of the home thread (band 2), in their
--    old order, under the same id and with clientOpId = that id. Unassigned ones (step 3) are never sent: a post is
--    only ever sent under the account it was written under.
-- 5. DROP TABLE persistent_agent_messages in this same file: a replay finds no source, and nothing a later Clear
--    misses stays on disk.
--
-- Rules as in 154: per-statement idempotence (IF NOT EXISTS, INSERT OR IGNORE), no CHECK constraints, ISO text
-- times copied as written, not mirrored into schema.sql. Every later write goes through the persistent-agents
-- store (orchestrator/persistentAgents/store/).

CREATE TABLE IF NOT EXISTS persistent_agent_messages (
  id                    TEXT PRIMARY KEY,
  agent_id              TEXT NOT NULL,
  connection_id         TEXT,
  direction             TEXT NOT NULL,
  author                TEXT NOT NULL,
  kind                  TEXT NOT NULL,
  body                  TEXT NOT NULL,
  links_json            TEXT,
  delivery_json         TEXT,
  attachments_json      TEXT,
  brief_entity_type     TEXT,
  brief_entity_id       TEXT,
  remote_ref            TEXT,
  relay_seq             INTEGER,
  relay_epoch           INTEGER,
  remote_out_seq        INTEGER,
  remote_event_id       TEXT,
  remote_created_at     TEXT,
  is_probe              INTEGER NOT NULL DEFAULT 0,
  send_state            TEXT,
  send_attempts         INTEGER NOT NULL DEFAULT 0,
  reconcile_attempts    INTEGER NOT NULL DEFAULT 0,
  next_attempt_at       TEXT,
  last_error            TEXT,
  content_hash          TEXT,
  claim_generation      INTEGER,
  sent_at               TEXT,
  picked_up_at          TEXT,
  remote_ack            TEXT,
  remote_ack_at         TEXT,
  read_at               TEXT,
  client_correlation_id TEXT,
  intent_id             TEXT,
  assignment_generation INTEGER,
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL
);

INSERT OR IGNORE INTO persistent_agent_threads (id, account_id, origin, is_home, home_agent_id, created_at, updated_at)
SELECT a.id, a.account_id, a.origin, 1, a.id, a.created_at, a.updated_at
  FROM persistent_agents a;

INSERT OR IGNORE INTO persistent_agent_thread_members (thread_id, agent_id, joined_seq, created_at, updated_at)
SELECT a.id, a.id, 0, a.created_at, a.updated_at
  FROM persistent_agents a;

INSERT OR IGNORE INTO persistent_agent_thread_messages
  (id, thread_id, account_id, origin, band, order_key, client_op_id, record_kind, sender_kind, sender_agent_id,
   addressed_all, addressed_json, body, links_json, delivery_json, at, last_error,
   legacy_direction, legacy_author, legacy_kind, legacy_connection_id, legacy_send_state, legacy_remote_event_id,
   legacy_sent_at, legacy_picked_up_at, legacy_remote_ack, legacy_remote_ack_at, is_probe, read_at, created_at, updated_at)
SELECT m.id, m.agent_id,
       CASE WHEN c.id IS NOT NULL AND json_valid(c.remote_json)
                 AND json_extract(c.remote_json, '$.accountId') = a.account_id
                 AND json_extract(c.remote_json, '$.origin') = a.origin
            THEN a.account_id END,
       CASE WHEN c.id IS NOT NULL AND json_valid(c.remote_json)
                 AND json_extract(c.remote_json, '$.accountId') = a.account_id
                 AND json_extract(c.remote_json, '$.origin') = a.origin
            THEN a.origin END,
       0,
       ROW_NUMBER() OVER (PARTITION BY m.agent_id ORDER BY m.created_at, m.rowid),
       CASE WHEN m.direction = 'out' THEN m.id END,
       CASE m.kind WHEN 'delivery_report' THEN 'delivery_report' WHEN 'system' THEN 'system' ELSE 'message' END,
       CASE m.author WHEN 'user' THEN 'user' WHEN 'agent' THEN 'agent' ELSE 'system' END,
       CASE WHEN m.author = 'agent' THEN m.agent_id END,
       CASE WHEN m.author = 'user' THEN 1 ELSE 0 END,
       '[]', m.body, COALESCE(m.links_json, '[]'), m.delivery_json, COALESCE(m.remote_created_at, m.created_at),
       m.last_error,
       m.direction, m.author, m.kind, m.connection_id,
       CASE WHEN m.direction != 'out' THEN NULL
            WHEN m.send_state IN ('creating', 'in_flight') THEN 'ambiguous'
            WHEN m.send_state = 'queued' THEN 'failed'
            ELSE m.send_state END,
       CASE WHEN m.direction = 'out' THEN m.id ELSE m.remote_event_id END,
       m.sent_at, m.picked_up_at, m.remote_ack, m.remote_ack_at, m.is_probe, m.read_at, m.created_at, m.updated_at
  FROM persistent_agent_messages m
  JOIN persistent_agents a ON a.id = m.agent_id
  JOIN persistent_agent_threads t ON t.id = m.agent_id
  LEFT JOIN persistent_agent_connections c ON c.id = m.connection_id
 WHERE NOT (m.direction = 'out' AND m.send_state = 'queued' AND m.is_probe = 0);

INSERT OR IGNORE INTO persistent_agent_thread_messages
  (id, thread_id, account_id, origin, band, order_key, client_op_id, record_kind, sender_kind, addressed_all,
   addressed_json, mentions_json, body, links_json, post_state, post_attempts, legacy_connection_id, created_at,
   updated_at)
SELECT m.id, m.agent_id,
       CASE WHEN c.id IS NOT NULL AND json_valid(c.remote_json)
                 AND json_extract(c.remote_json, '$.accountId') = a.account_id
                 AND json_extract(c.remote_json, '$.origin') = a.origin
            THEN a.account_id END,
       CASE WHEN c.id IS NOT NULL AND json_valid(c.remote_json)
                 AND json_extract(c.remote_json, '$.accountId') = a.account_id
                 AND json_extract(c.remote_json, '$.origin') = a.origin
            THEN a.origin END,
       2,
       ROW_NUMBER() OVER (PARTITION BY m.agent_id ORDER BY m.created_at, m.rowid),
       m.id, 'message', 'user', 1, '[]', '[]', m.body, COALESCE(m.links_json, '[]'), 'pending', 0, m.connection_id,
       m.created_at, m.updated_at
  FROM persistent_agent_messages m
  JOIN persistent_agents a ON a.id = m.agent_id
  JOIN persistent_agent_threads t ON t.id = m.agent_id
  LEFT JOIN persistent_agent_connections c ON c.id = m.connection_id
 WHERE m.direction = 'out' AND m.send_state = 'queued' AND m.is_probe = 0;

DROP TABLE IF EXISTS persistent_agent_messages;
