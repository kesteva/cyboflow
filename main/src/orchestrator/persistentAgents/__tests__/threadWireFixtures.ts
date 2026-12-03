/**
 * Wire-shape builders for the agent-thread store tests: record, delivery and summary views in the protocol-2
 * shapes, plus valid ids and a store over the threads test database.
 */
import type Database from 'better-sqlite3';
import {
  TURN_LIMIT_DEFAULT,
  encodeFeedCursor,
  type DirectoryAgentView,
  type ThreadDeliveryView,
  type ThreadRecordView,
  type ThreadSummaryView,
  type ThreadsAccountState,
  type ThreadsSnapshot,
} from '../../../../../shared/types/relayProtocol';
import { makeThreadsTestDb } from '../../../services/persistentAgents/__tests__/threadsFixtures';
import { PersistentAgentStore } from '../persistentAgentStore';
import type { ThreadsIdentity } from '../rows';

export const NOW_MS = Date.parse('2026-12-02T12:00:00.000Z');
export const IDENTITY: ThreadsIdentity = { origin: 'https://cloud.test', accountId: 'acct-1' };
export const OTHER_IDENTITY: ThreadsIdentity = { origin: 'https://cloud.test', accountId: 'acct-2' };
export const AGENT_A = '11111111-2222-4333-8444-555555555555';
export const AGENT_B = '66666666-7777-4888-9999-aaaaaaaaaaaa';

const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
function b32(n: number, len: number): string {
  let s = '';
  let v = n;
  do {
    s = B32[v % 32] + s;
    v = Math.floor(v / 32);
  } while (v > 0);
  return s.padStart(len, 'a');
}
export const recId = (n: number): string => `rec_${b32(n, 26)}`;
export const groupId = (n: number): string => `th_${b32(n, 26)}`;

export function makeThreadsStore(): { raw: Database.Database; store: PersistentAgentStore; clock: { advance(ms: number): void } } {
  const { raw, db } = makeThreadsTestDb();
  let t = NOW_MS;
  let ids = 0;
  const store = new PersistentAgentStore(db, {
    now: () => new Date(t),
    newId: () => `id-${String(++ids).padStart(4, '0')}`,
  });
  return { raw, store, clock: { advance(ms: number) { t += ms; } } };
}

export function account(over: Partial<ThreadsAccountState> = {}): ThreadsAccountState {
  return {
    threadsEnabled: true, epoch: 1, history: 'off', historyGeneration: 1, keptBytes: 0, quotaBytes: 1_000_000_000,
    historyFull: false, storeFull: false, userDisplayName: null, ...over,
  };
}

export function summary(threadId: string, over: Partial<ThreadSummaryView> = {}): ThreadSummaryView {
  const isHome = !threadId.startsWith('th_');
  return {
    threadId, isHome, title: isHome ? null : 'Plan', titleUnreadable: false, archived: false, deleting: false,
    head: null, headAt: null, deliveriesHead: 0, clearedThrough: null, epochStarts: [],
    members: isHome ? [{ agentId: threadId, joinedSeq: 0 }] : [{ agentId: AGENT_A, joinedSeq: 0 }],
    readThrough: null, unread: 0,
    round: { round: 0, autoUsed: 0, limit: TURN_LIMIT_DEFAULT, paused: false, heldCount: 0 },
    createdAt: NOW_MS, ...over,
  };
}

export function directoryAgent(agentId: string, over: Partial<DirectoryAgentView> = {}): DirectoryAgentView {
  return {
    agentId, handle: 'duet', name: 'Duet', vendor: 'anthropic-duet', archived: false, handleConflict: null,
    generation: 3, connection: null, operation: null, createdAt: NOW_MS, ...over,
  };
}

export function snapshot(epoch: number, changeSeq: number, over: Partial<ThreadsSnapshot> = {}): ThreadsSnapshot {
  return {
    epoch, cursor: encodeFeedCursor({ epoch, changeSeq }), account: account({ epoch }),
    agents: [], threads: [], deletedThreadIds: [], ...over,
  };
}

export const cursor = (epoch: number, changeSeq: number): string => encodeFeedCursor({ epoch, changeSeq });

export function recordView(threadId: string, seq: number, over: Partial<ThreadRecordView> = {}): ThreadRecordView {
  return {
    recordId: recId(seq), threadId, clientOpId: null, epoch: 1, seq, at: NOW_MS + seq * 1000, expiresAt: null,
    kind: 'message', sender: { kind: 'agent', agentId: AGENT_A }, addressed: { all: false, agentIds: [] },
    body: `message ${seq}`, links: [], system: null, delivery: null, importedFrom: null, moved: null,
    quotaFallback: false, ...over,
  };
}

export function deliveryView(recordId: string, over: Partial<ThreadDeliveryView> = {}): ThreadDeliveryView {
  return { recordId, agentId: AGENT_A, state: 'on_bridge', reason: null, addressed: true, at: NOW_MS, ...over };
}
