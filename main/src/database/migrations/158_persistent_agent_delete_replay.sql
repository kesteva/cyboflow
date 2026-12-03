-- Migration 158: the account epoch a delete was last accepted under (additive only).
--
-- persistent_agent_delete_ledger keeps every clear, thread delete and history delete this machine issued, with
-- the bound cyboflow cloud first accepted it with. After a server restore (a new account epoch) every delete the
-- restored account may have lost is sent again with that original bound, so it can never erase anything written
-- after it. sent_epoch is the account epoch this machine last saw the delete accepted under (from the delete's
-- answer, or from the feed reporting the operation): a delete whose sent_epoch is below the account's epoch is
-- re-sent once, and then carries the new epoch. Recording it per row makes the re-send survive a restart
-- between the new snapshot and the re-send. NULL until the delete is first accepted.
--
-- Same rules as 154: ALTER ... ADD only (the per-statement runner tolerates "duplicate column name" on a
-- replay), no CHECK constraints, not mirrored into schema.sql. Every write goes through the persistent-agents
-- store (orchestrator/persistentAgents/store/).

ALTER TABLE persistent_agent_delete_ledger ADD COLUMN sent_epoch INTEGER;
