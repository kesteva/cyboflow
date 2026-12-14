-- Migration 161: take one fresh snapshot of the account feed (data only).
--
-- The connection rows of persistent agents are a cache of the account directory. Builds before this one also wrote
-- them from this machine's own observations (a verification earned from the per-connection mailbox, last_seen_at as
-- the later of a vendor call and a pickup, pairing facts kept under older remote_json keys). The feed rewrites a
-- connection only when the directory reports its agent again, so a quiet agent would keep those values. Clearing the
-- stored cursor makes the next feed run take a snapshot, which mirrors every agent's connection summary as the
-- directory reports it.
--
-- Data only, no schema change (not mirrored into schema.sql). Applied once (the ledger tracks this file); a re-run
-- only costs one more snapshot.

UPDATE persistent_agent_feed_state SET cursor = NULL WHERE cursor IS NOT NULL;
