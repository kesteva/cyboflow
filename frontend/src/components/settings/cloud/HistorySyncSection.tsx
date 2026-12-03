/**
 * Settings → Integrations, directly under the cyboflow cloud card: the account's thread-history option.
 *
 * Shown only while the feature runs AND a cyboflow cloud account is signed in; otherwise it renders nothing and
 * calls nothing (a release build, a computer with no account). Turning the option ON asks for the disclosure in
 * historyCopy.ts and takes the Bridge entitlement; turning it OFF and both deletes only need the signed-in
 * computer, so they keep working when the entitlement is lost. Every figure comes from main's account state:
 * this component does no quota arithmetic of its own.
 */
import { useEffect, useState } from 'react';
import { History } from 'lucide-react';
import { Button } from '../../ui/Button';
import { Modal, ModalBody, ModalFooter, ModalHeader } from '../../ui/Modal';
import { SettingsSection } from '../../ui/SettingsSection';
import { Toggle } from '../../ui/Toggle';
import { Chip } from '../../landing/QueuePrimitives';
import { ConfirmDialog } from '../../ConfirmDialog';
import { useCloudAccountStore, hasBridgeEntitlement } from '../../../stores/cloudAccountStore';
import { usePersistentAgentsStore } from '../../../stores/persistentAgentsStore';
import { useThreadHistoryStore } from '../../../stores/threadHistoryStore';
import {
  HISTORY_DELETE_BUTTON,
  HISTORY_DELETE_CONFIRM_BUTTON,
  HISTORY_DELETE_CONFIRM_MESSAGE,
  HISTORY_DELETE_CONFIRM_TITLE,
  HISTORY_DELETE_DONE_NOTE,
  HISTORY_DELETE_PENDING,
  HISTORY_DELETE_PENDING_NOTE,
  HISTORY_DELETE_REFUSED_NOTE,
  HISTORY_DISCLOSURE_POINTS,
  HISTORY_DISCLOSURE_TEXT_VERSION,
  HISTORY_ENABLE_CANCEL,
  HISTORY_ENABLE_CONFIRM,
  HISTORY_ENABLE_INTRO,
  HISTORY_ENABLE_TITLE,
  HISTORY_FULL_LABEL,
  HISTORY_FULL_NOTE,
  HISTORY_NOT_ENTITLED_REASON,
  HISTORY_SECTION_DESCRIPTION,
  HISTORY_SECTION_TITLE,
  HISTORY_STORE_FULL_NOTE,
  HISTORY_SWITCH_HELP_OFF,
  HISTORY_SWITCH_HELP_ON,
  HISTORY_SWITCH_LABEL,
  HISTORY_SWITCH_UNKNOWN,
  formatKeptOfQuota,
} from './historyCopy';

export function HistorySyncSection(): React.JSX.Element | null {
  useEffect(() => useCloudAccountStore.getState().init(), []);

  const cloud = useCloudAccountStore((s) => s.status);
  const running = usePersistentAgentsStore((s) => s.featureStatus?.running === true);
  const state = useThreadHistoryStore((s) => s.state);
  const loadError = useThreadHistoryStore((s) => s.loadError);
  const pending = useThreadHistoryStore((s) => s.pending);
  const actionError = useThreadHistoryStore((s) => s.actionError);
  const deleteDone = useThreadHistoryStore((s) => s.deleteDone);
  const setEnabled = useThreadHistoryStore((s) => s.setEnabled);
  const deleteAll = useThreadHistoryStore((s) => s.deleteAll);
  const clearActionError = useThreadHistoryStore((s) => s.clearActionError);

  const [enableOpen, setEnableOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);

  const signedIn =
    cloud?.available === true &&
    cloud.account !== null &&
    (cloud.display === 'signed_in' || cloud.display === 'needs_update');
  const visible = running && signedIn;

  // Open the store's subscription only while visible; reload whenever the cloud status changes.
  useEffect(() => {
    if (!visible) return undefined;
    const release = useThreadHistoryStore.getState().init();
    return release;
  }, [visible]);
  useEffect(() => {
    if (visible) void useThreadHistoryStore.getState().load();
  }, [visible, cloud]);

  if (!visible) return null;

  const entitled = hasBridgeEntitlement(cloud);
  const known = state !== null && state.known;
  const enabled = known && state.enabled;
  const deleting = pending === 'delete' || state?.deletePending === true;
  const busy = pending !== null;

  // Turning off is always available; turning on needs a known state and the entitlement.
  let switchDisabledReason: string | undefined;
  if (busy) switchDisabledReason = 'Saving…';
  else if (!known) switchDisabledReason = HISTORY_SWITCH_UNKNOWN;
  else if (!enabled && !entitled) switchDisabledReason = HISTORY_NOT_ENTITLED_REASON;

  const onSwitch = (next: boolean): void => {
    clearActionError();
    if (next) setEnableOpen(true);
    else void setEnabled(false);
  };

  const confirmEnable = async (): Promise<void> => {
    if (state === null) return;
    const ok = await setEnabled(true, HISTORY_DISCLOSURE_TEXT_VERSION);
    if (ok) setEnableOpen(false);
  };

  return (
    <div data-testid="history-sync-section">
      <SettingsSection
        title={HISTORY_SECTION_TITLE}
        description={HISTORY_SECTION_DESCRIPTION}
        icon={<History className="h-4 w-4" />}
        className="ml-0"
      >
        <div className="flex flex-col gap-2 rounded-lg border border-border-primary bg-surface-primary px-4 py-3">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-[12px] font-bold text-text-primary">{HISTORY_SWITCH_LABEL}</p>
              <p data-testid="history-switch-help" className="text-[11px] text-text-tertiary">
                {!known ? HISTORY_SWITCH_UNKNOWN : enabled ? HISTORY_SWITCH_HELP_ON : HISTORY_SWITCH_HELP_OFF}
              </p>
            </div>
            <span data-testid="history-switch" title={switchDisabledReason}>
              <Toggle
                checked={enabled}
                disabled={switchDisabledReason !== undefined}
                aria-label={HISTORY_SWITCH_LABEL}
                onChange={onSwitch}
              />
            </span>
          </div>
          {!entitled && !enabled && known && (
            <p data-testid="history-not-entitled" className="text-[11px] text-text-tertiary">
              {HISTORY_NOT_ENTITLED_REASON}
            </p>
          )}

          {known && state !== null && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[11px] text-text-tertiary">Kept</span>
              <span data-testid="history-kept" className="text-[11px] font-bold text-text-secondary">
                {formatKeptOfQuota(state.keptBytes, state.quotaBytes)}
              </span>
              {state.historyFull && (
                <span data-testid="history-full">
                  <Chip tone="warning" noTruncate>
                    {HISTORY_FULL_LABEL}
                  </Chip>
                </span>
              )}
            </div>
          )}
          {known && state?.historyFull === true && (
            <p className="text-[11px] text-text-tertiary">{HISTORY_FULL_NOTE}</p>
          )}
          {known && state?.storeFull === true && (
            <p data-testid="history-store-full" role="status" className="text-[11px] text-status-warning">
              {HISTORY_STORE_FULL_NOTE}
            </p>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              data-testid="history-delete-button"
              disabled={busy || deleting}
              onClick={() => {
                clearActionError();
                setDeleteOpen(true);
              }}
            >
              {deleting ? HISTORY_DELETE_PENDING : HISTORY_DELETE_BUTTON}
            </Button>
          </div>
          {state?.deletePending === true && (
            <p data-testid="history-delete-pending" role="status" className="text-[11px] text-text-tertiary">
              {state.deleteReason === null ? HISTORY_DELETE_PENDING_NOTE : `${HISTORY_DELETE_PENDING_NOTE} ${state.deleteReason}`}
            </p>
          )}
          {state?.deleteRefused === true && state.deletePending === false && (
            <p data-testid="history-delete-refused" role="alert" className="text-[11px] text-status-error">
              {HISTORY_DELETE_REFUSED_NOTE}
            </p>
          )}
          {deleteDone && state?.deletePending !== true && state?.deleteRefused !== true && (
            <p data-testid="history-delete-done" role="status" className="text-[11px] text-text-tertiary">
              {HISTORY_DELETE_DONE_NOTE}
            </p>
          )}
          {loadError !== null && state === null && (
            <p role="alert" className="text-[11px] text-status-error">
              {loadError}
            </p>
          )}
          {actionError !== null && !enableOpen && (
            <p data-testid="history-error" role="alert" className="text-[11px] text-status-error">
              {actionError}
            </p>
          )}
        </div>
      </SettingsSection>

      <Modal
        isOpen={enableOpen}
        onClose={() => {
          if (pending !== 'enable') setEnableOpen(false);
        }}
        size="md"
      >
        <div data-testid="history-enable-dialog" className="flex min-h-0 flex-1 flex-col">
          <ModalHeader title={HISTORY_ENABLE_TITLE} />
          <ModalBody>
            <p className="mb-2 text-[12px] text-text-secondary">{HISTORY_ENABLE_INTRO}</p>
            <ul className="flex flex-col gap-2 text-[12px] text-text-secondary">
              {HISTORY_DISCLOSURE_POINTS.map((point) => (
                <li key={point} data-testid="history-disclosure-point">
                  {point}
                </li>
              ))}
            </ul>
            {actionError !== null && (
              <p data-testid="history-enable-error" role="alert" className="mt-3 text-[12px] text-status-error">
                {actionError}
              </p>
            )}
          </ModalBody>
          <ModalFooter>
            <Button
              variant="ghost"
              data-testid="history-enable-cancel"
              disabled={pending === 'enable'}
              onClick={() => setEnableOpen(false)}
            >
              {HISTORY_ENABLE_CANCEL}
            </Button>
            <Button
              variant="primary"
              data-testid="history-enable-confirm"
              loading={pending === 'enable'}
              disabled={pending === 'enable' || !entitled}
              onClick={() => void confirmEnable()}
            >
              {HISTORY_ENABLE_CONFIRM}
            </Button>
          </ModalFooter>
        </div>
      </Modal>

      <ConfirmDialog
        isOpen={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        onConfirm={() => void deleteAll()}
        title={HISTORY_DELETE_CONFIRM_TITLE}
        message={HISTORY_DELETE_CONFIRM_MESSAGE}
        confirmText={HISTORY_DELETE_CONFIRM_BUTTON}
      />
    </div>
  );
}
