-- Migration 159: home threads of agents this machine created count as opened here.
--
-- Under protocol 1 every reply was pulled into this machine's database whether or not the user looked at it. After
-- the cut-over, a thread's records reach this machine only through thread sync, which runs for threads opened here
-- (opened_at set). Migration 157 and the home thread made with a new agent left opened_at NULL, so an agent's replies
-- were not stored here until its thread was viewed, and expired on the server meanwhile when history is off.
--
-- Every home thread whose agent was not adopted from the account's directory (an agent created on this machine, or
-- one from before the cut-over) is stamped opened, at its creation time. Adopted agents keep the lazy rule: their
-- thread syncs once it is opened on this machine. createAgent stamps the home thread of an agent created from now on.
--
-- Data only, no schema change (not mirrored into schema.sql). Idempotent: COALESCE keeps a time already set.

UPDATE persistent_agent_threads
   SET opened_at = COALESCE(opened_at, created_at)
 WHERE is_home = 1
   AND opened_at IS NULL
   AND home_agent_id IN (SELECT id FROM persistent_agents WHERE directory_state != 'adopted');
