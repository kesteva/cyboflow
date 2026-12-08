/**
 * persistent_agent_events retention.
 *
 * Part of the persistent-agents store (storeCore.ts has the write discipline): each function takes the
 * StoreCore; a write runs as one queued transaction and emits after it commits.
 */
import { GLOBAL_QUEUE, type StoreCore } from './storeCore';

export async function pruneEvents(core: StoreCore, olderThanIso: string): Promise<number> {
  return core.write(GLOBAL_QUEUE, () => {
    const r = core.stmt('DELETE FROM persistent_agent_events WHERE created_at < ?').run(olderThanIso);
    return { result: r.changes, emits: [] };
  });
}
