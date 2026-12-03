/**
 * threadHistoryStore: ref-counted init (subscribe, then seed), signals re-query, a slow answer never overwrites a
 * newer one, the enable call carries the disclosure version, and every failure leaves the state untouched.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { makeHistoryState } from '../../components/agentsEnv/__tests__/fixtures';
import type { AgentsChangedEvent } from '../../components/agentsEnv/types';

let calls: string[];
let historyQuery: ReturnType<typeof vi.fn>;
let refreshMutate: ReturnType<typeof vi.fn>;
let setMutate: ReturnType<typeof vi.fn>;
let deleteMutate: ReturnType<typeof vi.fn>;
let handlers: { onData: (e: AgentsChangedEvent) => void } | null;
let unsubscribe: ReturnType<typeof vi.fn>;

vi.mock('../../trpc/client', () => ({
  trpc: {
    cyboflow: {
      cloud: { unlock: { mutate: vi.fn() } },
      persistentAgents: {
        historyState: { get query() { return historyQuery; } },
        refreshHistoryState: { get mutate() { return refreshMutate; } },
        setHistoryEnabled: { get mutate() { return setMutate; } },
        deleteHistory: { get mutate() { return deleteMutate; } },
        onAgentsChanged: {
          subscribe: vi.fn().mockImplementation((_i: undefined, h: { onData: (e: AgentsChangedEvent) => void }) => {
            calls.push('subscribe');
            handlers = h;
            return { unsubscribe };
          }),
        },
      },
    },
  },
}));

import { useThreadHistoryStore, HISTORY_SIGNAL_DEBOUNCE_MS } from '../threadHistoryStore';

const initial = useThreadHistoryStore.getState();
const event = (kind: AgentsChangedEvent['kind']): AgentsChangedEvent => ({ kind, agentId: null });

beforeEach(() => {
  vi.useFakeTimers();
  calls = [];
  handlers = null;
  unsubscribe = vi.fn();
  historyQuery = vi.fn().mockImplementation(async () => {
    calls.push('query');
    return makeHistoryState();
  });
  refreshMutate = vi.fn().mockResolvedValue({ ok: false, error: 'not_signed_in', message: '' });
  setMutate = vi.fn().mockResolvedValue({ ok: true, history: makeHistoryState({ enabled: true }) });
  deleteMutate = vi.fn().mockResolvedValue({ ok: true, opId: 'hdel:1', state: 'pending' });
  useThreadHistoryStore.setState({ ...initial, state: null, loadError: null, pending: null, actionError: null, deleteDone: false });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('threadHistoryStore', () => {
  it('subscribes before it seeds, and the last teardown closes the subscription and drops the state', async () => {
    const release = useThreadHistoryStore.getState().init();
    const second = useThreadHistoryStore.getState().init();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual(['subscribe', 'query']);
    expect(useThreadHistoryStore.getState().state?.known).toBe(true);
    release();
    expect(unsubscribe).not.toHaveBeenCalled();
    second();
    second();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(useThreadHistoryStore.getState().state).toBeNull();
  });

  it('does not query while nothing holds it open', async () => {
    await useThreadHistoryStore.getState().load();
    expect(historyQuery).not.toHaveBeenCalled();
  });

  it('a history or status signal re-queries once after the debounce; other kinds do not', async () => {
    const release = useThreadHistoryStore.getState().init();
    await vi.advanceTimersByTimeAsync(0);
    historyQuery.mockClear();
    handlers?.onData(event('unread'));
    handlers?.onData(event('history'));
    handlers?.onData(event('status'));
    await vi.advanceTimersByTimeAsync(HISTORY_SIGNAL_DEBOUNCE_MS + 1);
    expect(historyQuery).toHaveBeenCalledTimes(1);
    release();
  });

  it('asks the account once when this machine has no state yet, and keeps the unknown state if that fails', async () => {
    historyQuery.mockResolvedValue(makeHistoryState({ known: false, quotaBytes: 0 }));
    refreshMutate.mockResolvedValue({ ok: true, history: makeHistoryState({ enabled: true, keptBytes: 5 }) });
    const release = useThreadHistoryStore.getState().init();
    await vi.advanceTimersByTimeAsync(0);
    expect(useThreadHistoryStore.getState().state?.enabled).toBe(true);
    expect(useThreadHistoryStore.getState().state?.keptBytes).toBe(5);
    refreshMutate.mockRejectedValue(new Error('offline'));
    await useThreadHistoryStore.getState().load();
    expect(useThreadHistoryStore.getState().state?.known).toBe(false);
    release();
  });

  it('a slow answer never overwrites a newer one', async () => {
    let first!: (v: unknown) => void;
    historyQuery.mockImplementationOnce(() => new Promise((r) => { first = r; }));
    const release = useThreadHistoryStore.getState().init();
    historyQuery.mockResolvedValueOnce(makeHistoryState({ keptBytes: 2 }));
    await useThreadHistoryStore.getState().load();
    first(makeHistoryState({ keptBytes: 1 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(useThreadHistoryStore.getState().state?.keptBytes).toBe(2);
    release();
  });

  it('a failed load with nothing held reports it', async () => {
    historyQuery.mockRejectedValue(new Error('boom'));
    const release = useThreadHistoryStore.getState().init();
    await vi.advanceTimersByTimeAsync(0);
    expect(useThreadHistoryStore.getState().loadError).toBe('boom');
    expect(useThreadHistoryStore.getState().state).toBeNull();
    release();
  });

  it('turning on sends the disclosure version the dialog showed; turning off sends none', async () => {
    const ok = await useThreadHistoryStore.getState().setEnabled(true, 3);
    expect(ok).toBe(true);
    expect(setMutate).toHaveBeenCalledWith({ enabled: true, acknowledgedDisclosureVersion: 3 });
    expect(useThreadHistoryStore.getState().state?.enabled).toBe(true);
    setMutate.mockResolvedValue({ ok: true, history: makeHistoryState({ enabled: false }) });
    await useThreadHistoryStore.getState().setEnabled(false);
    expect(setMutate).toHaveBeenLastCalledWith({ enabled: false });
    expect(useThreadHistoryStore.getState().state?.enabled).toBe(false);
  });

  it('a refused switch keeps the state and says why', async () => {
    useThreadHistoryStore.setState({ state: makeHistoryState() });
    setMutate.mockResolvedValue({ ok: false, error: 'service_unavailable', message: '' });
    const ok = await useThreadHistoryStore.getState().setEnabled(true, 1);
    expect(ok).toBe(false);
    expect(useThreadHistoryStore.getState().state?.enabled).toBe(false);
    expect(useThreadHistoryStore.getState().actionError).toMatch(/./);
    expect(useThreadHistoryStore.getState().pending).toBeNull();
  });

  it('a thrown switch call becomes an error line', async () => {
    setMutate.mockRejectedValue(new Error('ipc down'));
    expect(await useThreadHistoryStore.getState().setEnabled(false)).toBe(false);
    expect(useThreadHistoryStore.getState().actionError).toBe('ipc down');
  });

  it('delete: accepted, then re-reads the state; a finished delete is remembered, a failed one says why', async () => {
    const release = useThreadHistoryStore.getState().init();
    await vi.advanceTimersByTimeAsync(0);
    historyQuery.mockClear();
    deleteMutate.mockResolvedValue({ ok: true, opId: 'hdel:1', state: 'done' });
    expect(await useThreadHistoryStore.getState().deleteAll()).toBe(true);
    expect(historyQuery).toHaveBeenCalledTimes(1);
    expect(useThreadHistoryStore.getState().deleteDone).toBe(true);
    deleteMutate.mockResolvedValue({ ok: false, error: 'not_signed_in', message: 'Sign in to cyboflow cloud to continue.' });
    expect(await useThreadHistoryStore.getState().deleteAll()).toBe(false);
    expect(useThreadHistoryStore.getState().deleteDone).toBe(false);
    expect(useThreadHistoryStore.getState().actionError).toBe('Sign in to cyboflow cloud to continue.');
    release();
  });

  it('only one action runs at a time', async () => {
    let resolve!: (v: unknown) => void;
    setMutate.mockImplementationOnce(() => new Promise((r) => { resolve = r; }));
    const first = useThreadHistoryStore.getState().setEnabled(true, 1);
    expect(await useThreadHistoryStore.getState().deleteAll()).toBe(false);
    expect(deleteMutate).not.toHaveBeenCalled();
    resolve({ ok: true, history: makeHistoryState({ enabled: true }) });
    await first;
  });
});
