-- Migration 156: the handle the account directory holds for an agent (additive only).
--
-- persistent_agents.handle stays this machine's handle: unique across the machine, the agent's cf/<handle>/
-- branch prefix. The account directory keeps its own handle per agent, unique within the account. The two
-- usually agree. They differ when the directory found the requested handle taken at registration and stored
-- the agent under a provisional `<handle>-<4 hex>`, or when an agent created on another computer has a handle
-- this machine already uses for another agent (this machine then gives it a placeholder handle). Either way the
-- user renames the agent to use it under one handle. relay_handle is NULL until the directory has reported the
-- agent (registration, or the feed). A rename made on another computer is recognised as a change of this value.
--
-- Same rules as 154: ALTER ... ADD only (the per-statement runner tolerates "duplicate column name" on a
-- replay), no CHECK constraints, not mirrored into schema.sql. Only the agent-thread workers write them, and
-- every write goes through the persistent-agents store (orchestrator/persistentAgents/store/).

ALTER TABLE persistent_agents ADD COLUMN relay_handle TEXT;
