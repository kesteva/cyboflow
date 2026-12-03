import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { makeCloudStatus, makeHistoryState, makeStatus } from '../../agentsEnv/__tests__/fixtures';
import type { CloudStatus } from '../../../../../shared/types/cloudAccountWire';
import { HISTORY_DISCLOSURE_VERSION } from '../../../../../shared/types/persistentAgents';

let cloudStatus: CloudStatus;
let historyQuery: ReturnType<typeof vi.fn>;
let refreshMutate: ReturnType<typeof vi.fn>;
let setMutate: ReturnType<typeof vi.fn>;
let deleteMutate: ReturnType<typeof vi.fn>;

vi.mock('../../../trpc/client', () => ({
  trpc: {
    cyboflow: {
      cloud: {
        status: { query: vi.fn().mockImplementation(async () => cloudStatus) },
        onCloudChanged: { subscribe: vi.fn().mockReturnValue({ unsubscribe: vi.fn() }) },
        unlock: { mutate: vi.fn() },
        refreshAccount: { mutate: vi.fn().mockImplementation(async () => cloudStatus) },
      },
      persistentAgents: {
        historyState: { get query() { return historyQuery; } },
        refreshHistoryState: { get mutate() { return refreshMutate; } },
        setHistoryEnabled: { get mutate() { return setMutate; } },
        deleteHistory: { get mutate() { return deleteMutate; } },
        onAgentsChanged: { subscribe: vi.fn().mockReturnValue({ unsubscribe: vi.fn() }) },
      },
    },
  },
}));

import { HistorySyncSection } from './HistorySyncSection';
import { useCloudAccountStore } from '../../../stores/cloudAccountStore';
import { usePersistentAgentsStore } from '../../../stores/persistentAgentsStore';
import { useThreadHistoryStore } from '../../../stores/threadHistoryStore';
import {
  HISTORY_DELETE_CONFIRM_MESSAGE,
  HISTORY_DISCLOSURE_POINTS,
  HISTORY_FULL_LABEL,
  HISTORY_NOT_ENTITLED_REASON,
  HISTORY_SWITCH_HELP_OFF,
  HISTORY_SWITCH_HELP_ON,
} from './historyCopy';

const historyInitial = useThreadHistoryStore.getState();
const cloudInitial = useCloudAccountStore.getState();

function setup(opts: { cloud?: CloudStatus; running?: boolean } = {}): void {
  cloudStatus = opts.cloud ?? makeCloudStatus('signed_in');
  useCloudAccountStore.setState({ ...cloudInitial, status: cloudStatus });
  usePersistentAgentsStore.setState({ featureStatus: makeStatus({ running: opts.running ?? true }) });
}

beforeEach(() => {
  historyQuery = vi.fn().mockResolvedValue(makeHistoryState());
  refreshMutate = vi.fn().mockResolvedValue({ ok: false, error: 'not_signed_in', message: '' });
  setMutate = vi.fn().mockResolvedValue({ ok: true, history: makeHistoryState({ enabled: true }) });
  deleteMutate = vi.fn().mockResolvedValue({ ok: true, opId: 'hdel:1', state: 'pending' });
  useThreadHistoryStore.setState({ ...historyInitial, state: null, loadError: null, pending: null, actionError: null, deleteDone: false });
});

describe('HistorySyncSection: visibility', () => {
  it('renders nothing and calls nothing when the feature is not running', async () => {
    setup({ running: false });
    const { container } = render(<HistorySyncSection />);
    await Promise.resolve();
    expect(container).toBeEmptyDOMElement();
    expect(historyQuery).not.toHaveBeenCalled();
  });

  it('renders nothing when signed out, and when cloud is unavailable', async () => {
    setup({ cloud: makeCloudStatus('signed_out') });
    const { container, rerender } = render(<HistorySyncSection />);
    expect(container).toBeEmptyDOMElement();
    cloudStatus = { available: false };
    useCloudAccountStore.setState({ status: cloudStatus });
    rerender(<HistorySyncSection />);
    expect(container).toBeEmptyDOMElement();
    expect(historyQuery).not.toHaveBeenCalled();
  });

  it('shows once the feature runs and an account is signed in', async () => {
    setup();
    render(<HistorySyncSection />);
    expect(await screen.findByTestId('history-sync-section')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('history-kept')).toHaveTextContent('0 B of 1 GB'));
  });
});

describe('HistorySyncSection: the switch', () => {
  it('cannot turn on without confirming the dialog; cancel leaves it off', async () => {
    setup();
    render(<HistorySyncSection />);
    await screen.findByTestId('history-kept');
    fireEvent.click(screen.getByRole('switch', { name: 'Keep history in my account' }));
    const dialog = await screen.findByTestId('history-enable-dialog');
    expect(setMutate).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByTestId('history-enable-cancel'));
    await waitFor(() => expect(screen.queryByTestId('history-enable-dialog')).toBeNull());
    expect(setMutate).not.toHaveBeenCalled();
    expect(screen.getByRole('switch', { name: 'Keep history in my account' })).toHaveAttribute('aria-checked', 'false');
  });

  it('the dialog shows every disclosure point, and confirming acknowledges the version of the text it showed, not the one main reports', async () => {
    // Main reports another version: the dialog still acknowledges the version of its own text, so main can refuse a
    // renderer whose disclosure text is out of date instead of accepting an echo of its own number.
    historyQuery.mockResolvedValue(makeHistoryState({ disclosureVersion: HISTORY_DISCLOSURE_VERSION + 3 }));
    setup();
    render(<HistorySyncSection />);
    await screen.findByTestId('history-kept');
    fireEvent.click(screen.getByRole('switch', { name: 'Keep history in my account' }));
    const dialog = await screen.findByTestId('history-enable-dialog');
    const shown = within(dialog).getAllByTestId('history-disclosure-point').map((li) => li.textContent);
    expect(shown).toEqual([...HISTORY_DISCLOSURE_POINTS]);
    fireEvent.click(within(dialog).getByTestId('history-enable-confirm'));
    await waitFor(() => expect(setMutate).toHaveBeenCalledWith({ enabled: true, acknowledgedDisclosureVersion: HISTORY_DISCLOSURE_VERSION }));
    await waitFor(() => expect(screen.queryByTestId('history-enable-dialog')).toBeNull());
    expect(screen.getByRole('switch', { name: 'Keep history in my account' })).toHaveAttribute('aria-checked', 'true');
  });

  it('a refused turn-on keeps the dialog open with the reason, and the switch off', async () => {
    setMutate.mockResolvedValue({ ok: false, error: 'service_unavailable', message: '' });
    setup();
    render(<HistorySyncSection />);
    await screen.findByTestId('history-kept');
    fireEvent.click(screen.getByRole('switch', { name: 'Keep history in my account' }));
    fireEvent.click(await screen.findByTestId('history-enable-confirm'));
    expect(await screen.findByTestId('history-enable-error')).toBeInTheDocument();
    expect(screen.getByTestId('history-enable-dialog')).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'Keep history in my account' })).toHaveAttribute('aria-checked', 'false');
  });

  it('turning off needs no dialog and sends no disclosure version', async () => {
    historyQuery.mockResolvedValue(makeHistoryState({ enabled: true }));
    setMutate.mockResolvedValue({ ok: true, history: makeHistoryState({ enabled: false }) });
    setup();
    render(<HistorySyncSection />);
    await waitFor(() => expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'true'));
    fireEvent.click(screen.getByRole('switch'));
    await waitFor(() => expect(setMutate).toHaveBeenCalledWith({ enabled: false }));
    expect(screen.queryByTestId('history-enable-dialog')).toBeNull();
  });

  it('with the entitlement lost the switch cannot turn on, but turning off and the delete still work', async () => {
    setup({ cloud: makeCloudStatus('signed_in', { bridgeEntitled: false }) });
    historyQuery.mockResolvedValue(makeHistoryState({ enabled: false }));
    const { unmount } = render(<HistorySyncSection />);
    await screen.findByTestId('history-kept');
    expect(screen.getByRole('switch')).toBeDisabled();
    expect(screen.getByTestId('history-not-entitled')).toHaveTextContent(HISTORY_NOT_ENTITLED_REASON);
    expect(screen.getByTestId('history-delete-button')).toBeEnabled();
    unmount();

    useThreadHistoryStore.setState({ state: null });
    historyQuery.mockResolvedValue(makeHistoryState({ enabled: true }));
    setMutate.mockResolvedValue({ ok: true, history: makeHistoryState({ enabled: false }) });
    render(<HistorySyncSection />);
    await waitFor(() => expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'true'));
    expect(screen.getByRole('switch')).toBeEnabled();
    fireEvent.click(screen.getByRole('switch'));
    await waitFor(() => expect(setMutate).toHaveBeenCalledWith({ enabled: false }));
    fireEvent.click(screen.getByTestId('history-delete-button'));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete history' }));
    await waitFor(() => expect(deleteMutate).toHaveBeenCalledTimes(1));
  });

  it('while this machine has no account state the switch waits', async () => {
    historyQuery.mockResolvedValue(makeHistoryState({ known: false, quotaBytes: 0 }));
    setup();
    render(<HistorySyncSection />);
    await waitFor(() => expect(screen.getByTestId('history-switch-help')).toHaveTextContent('Waiting for your'));
    expect(screen.getByRole('switch')).toBeDisabled();
    expect(screen.queryByTestId('history-kept')).toBeNull();
  });
});

describe('HistorySyncSection: kept size and delete', () => {
  it('with history off but some kept, the help says the kept history stays until deleted', async () => {
    historyQuery.mockResolvedValue(makeHistoryState({ enabled: false, keptBytes: 12_400_000 }));
    setup();
    render(<HistorySyncSection />);
    await waitFor(() => expect(screen.getByTestId('history-kept')).toHaveTextContent('12 MB of 1 GB'));
    expect(screen.getByTestId('history-switch-help')).toHaveTextContent(HISTORY_SWITCH_HELP_OFF);
    expect(screen.getByTestId('history-switch-help')).toHaveTextContent(/already kept stays until you delete it/);
  });

  it('with history on, the help says new messages are kept', async () => {
    historyQuery.mockResolvedValue(makeHistoryState({ enabled: true }));
    setup();
    render(<HistorySyncSection />);
    await waitFor(() => expect(screen.getByTestId('history-switch-help')).toHaveTextContent(HISTORY_SWITCH_HELP_ON));
  });

  it('shows kept size against the quota, and "History full" with its note', async () => {
    historyQuery.mockResolvedValue(makeHistoryState({ keptBytes: 1_000_000_000, historyFull: true }));
    setup();
    render(<HistorySyncSection />);
    await waitFor(() => expect(screen.getByTestId('history-kept')).toHaveTextContent('1 GB of 1 GB'));
    expect(screen.getByTestId('history-full')).toHaveTextContent(HISTORY_FULL_LABEL);
  });

  it('says so when the account store itself is full', async () => {
    historyQuery.mockResolvedValue(makeHistoryState({ storeFull: true }));
    setup();
    render(<HistorySyncSection />);
    expect(await screen.findByTestId('history-store-full')).toBeInTheDocument();
  });

  it('Delete history in my account asks first, says what a vendor read cannot be recalled, and cancel sends nothing', async () => {
    setup();
    render(<HistorySyncSection />);
    await screen.findByTestId('history-kept');
    fireEvent.click(screen.getByTestId('history-delete-button'));
    expect(await screen.findByText(HISTORY_DELETE_CONFIRM_MESSAGE)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(deleteMutate).not.toHaveBeenCalled();
  });

  it('a delete that is running shows it and cannot be started again', async () => {
    historyQuery.mockResolvedValue(makeHistoryState({ deletePending: true }));
    setup();
    render(<HistorySyncSection />);
    expect(await screen.findByTestId('history-delete-pending')).toBeInTheDocument();
    expect(screen.getByTestId('history-delete-button')).toBeDisabled();
  });

  it('a delete cyboflow cloud refused says nothing was deleted and can be asked again', async () => {
    historyQuery.mockResolvedValue(makeHistoryState({ deleteRefused: true }));
    setup();
    render(<HistorySyncSection />);
    expect(await screen.findByTestId('history-delete-refused')).toHaveTextContent('Nothing was deleted');
    expect(screen.getByTestId('history-delete-button')).toBeEnabled();
  });

  it('a running delete whose last try did not reach cyboflow cloud says why', async () => {
    historyQuery.mockResolvedValue(
      makeHistoryState({ deletePending: true, deleteReason: 'It has not reached cyboflow cloud yet. It is tried again.' }),
    );
    setup();
    render(<HistorySyncSection />);
    expect(await screen.findByTestId('history-delete-pending')).toHaveTextContent(
      'Deleting history in your account. This can take a moment. It has not reached cyboflow cloud yet. It is tried again.',
    );
  });

  it('a delete still running when the call returns is acknowledged once a later state shows it finished', async () => {
    // Accepted, not finished: the state says so.
    deleteMutate.mockResolvedValue({ ok: true, opId: 'hdel:1', state: 'pending' });
    historyQuery.mockResolvedValue(makeHistoryState());
    setup();
    render(<HistorySyncSection />);
    await screen.findByTestId('history-kept');
    historyQuery.mockResolvedValue(makeHistoryState({ deletePending: true }));
    fireEvent.click(screen.getByTestId('history-delete-button'));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete history' }));
    expect(await screen.findByTestId('history-delete-pending')).toBeInTheDocument();
    expect(screen.queryByTestId('history-delete-done')).toBeNull();
    // The feed reports it done: the next read of the state no longer says pending.
    historyQuery.mockResolvedValue(makeHistoryState({ deletePending: false, historyGeneration: 2 }));
    await useThreadHistoryStore.getState().load();
    expect(await screen.findByTestId('history-delete-done')).toBeInTheDocument();
    expect(screen.queryByTestId('history-delete-pending')).toBeNull();
  });

  it('a delete still running when the call returns that cyboflow cloud then refuses says nothing was deleted, not done', async () => {
    deleteMutate.mockResolvedValue({ ok: true, opId: 'hdel:1', state: 'pending' });
    setup();
    render(<HistorySyncSection />);
    await screen.findByTestId('history-kept');
    historyQuery.mockResolvedValue(makeHistoryState({ deletePending: true }));
    fireEvent.click(screen.getByTestId('history-delete-button'));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete history' }));
    await screen.findByTestId('history-delete-pending');
    historyQuery.mockResolvedValue(makeHistoryState({ deletePending: false, deleteRefused: true }));
    await useThreadHistoryStore.getState().load();
    expect(await screen.findByTestId('history-delete-refused')).toHaveTextContent('Nothing was deleted');
    expect(screen.queryByTestId('history-delete-done')).toBeNull();
  });

  it('a finished delete is acknowledged', async () => {
    deleteMutate.mockResolvedValue({ ok: true, opId: 'hdel:1', state: 'done' });
    setup();
    render(<HistorySyncSection />);
    await screen.findByTestId('history-kept');
    fireEvent.click(screen.getByTestId('history-delete-button'));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete history' }));
    expect(await screen.findByTestId('history-delete-done')).toBeInTheDocument();
  });
});
