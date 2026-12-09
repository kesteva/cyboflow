-- Migration 160: a name this machine still owes the account directory (additive only).
--
-- An agent not yet in the account directory is renamed on this machine only, and its registration then asks for
-- the name it has. A rename made while that registration is in flight is not in the request, and the directory's
-- feed may report the agent under the older name before the registration answer is applied here. Until the
-- directory has accepted the newer name, persistent_agents.directory_name_owed is 1: the feed does not take the
-- directory's name over it, and the directory sync sends it (after the registration, and again on a later run when
-- sending failed). NULL means nothing is owed.
--
-- Same rules as 154: ALTER ... ADD only (the per-statement runner tolerates "duplicate column name" on a replay),
-- no CHECK constraints, not mirrored into schema.sql. Every write goes through the persistent-agents store
-- (orchestrator/persistentAgents/store/).

ALTER TABLE persistent_agents ADD COLUMN directory_name_owed INTEGER;
