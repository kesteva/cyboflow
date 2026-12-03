-- Migration 155: where a post that will not be sent on its own stays in its thread (additive only).
--
-- A user post this machine could not deliver (it failed for good, or its outcome became unknown after a
-- server restore) keeps its text and stays where it was in the thread instead of sinking below every record
-- that arrives later. These two columns pin it right after the sequenced position that was newest in its
-- thread when it stopped (the thread's head or the newest record held here, whichever is later in display
-- order). frozen_after_seq is 0 when the thread had nothing yet. Both are NULL on every other row, and Resend
-- clears them (the post is pending again, at the bottom).
--
-- Same rules as 154: ALTER ... ADD only (the per-statement runner tolerates "duplicate column name" on a
-- replay), no CHECK constraints, not mirrored into schema.sql. Only the agent-thread workers write them, and
-- every write goes through the persistent-agents store (orchestrator/persistentAgents/store/).

ALTER TABLE persistent_agent_thread_messages ADD COLUMN frozen_after_epoch INTEGER;
ALTER TABLE persistent_agent_thread_messages ADD COLUMN frozen_after_seq INTEGER;
