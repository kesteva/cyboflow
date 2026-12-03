/**
 * Environment kill switches for Agents & Environments. Read per call (never cached), so a test or a
 * relaunch with the variable set takes effect without other state.
 *
 *  - CYBOFLOW_DISABLE_PERSISTENT_AGENTS=1: the pump and outbox stop, the nav item and rail section hide;
 *    data is kept, reads still answer, mutations refuse.
 *  - CYBOFLOW_DISABLE_BRIDGE=1: the Bridge connector makes no network requests (no drain, no doorbell).
 *  - CYBOFLOW_DISABLE_AGENT_THREADS=1: the agent-thread workers (feed consumer, post outbox, history pager,
 *    directory sync) make no thread API request; reads still answer and user posts stay pending locally.
 *    Inert until those workers are wired in; status().threadsDisabled reports it either way.
 */
export const PERSISTENT_AGENTS_KILL_SWITCH_ENV = 'CYBOFLOW_DISABLE_PERSISTENT_AGENTS';
export const BRIDGE_KILL_SWITCH_ENV = 'CYBOFLOW_DISABLE_BRIDGE';
export const THREADS_KILL_SWITCH_ENV = 'CYBOFLOW_DISABLE_AGENT_THREADS';

export function isPersistentAgentsKilled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[PERSISTENT_AGENTS_KILL_SWITCH_ENV] === '1';
}

export function isBridgeKilled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[BRIDGE_KILL_SWITCH_ENV] === '1';
}

export function isThreadsKilled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[THREADS_KILL_SWITCH_ENV] === '1';
}
