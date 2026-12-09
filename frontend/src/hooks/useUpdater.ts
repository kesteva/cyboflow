import { useEffect, useState } from 'react';
import type { FeedDeprecationNotice } from '../../../shared/types/updater';

// Mirrors the lifecycle of the in-app auto-updater (see shared/types/updater).
// 'unsupported' = dev / unpackaged build where the updater is a no-op.
// 'feed-deprecated' = the update feed can no longer update THIS install (e.g.
// a signing change); the only way forward is a manual download. It is sticky:
// once set, later error/available/download/downloaded events cannot knock the
// state out of it — only a check() that comes back without a deprecation
// notice (the notice was withdrawn) does.
export type UpdateUiState =
  | { status: 'idle' }
  | { status: 'checking' }
  | { status: 'available'; version: string }
  | { status: 'downloading'; percent: number }
  | { status: 'downloaded'; version: string }
  | { status: 'up-to-date' }
  | { status: 'unsupported' }
  | { status: 'error'; message: string }
  // `rechecking` is present (true) only while a check started from this state
  // is in flight.
  | { status: 'feed-deprecated'; notice: FeedDeprecationNotice; rechecking?: true };

// The last feed-deprecation notice any instance learned of. The one shared bit
// across otherwise per-instance state machines: a surface mounted after launch
// (Settings → Updates, About) must open already-deprecated instead of showing
// the ordinary "Check for updates" button.
let heldNotice: FeedDeprecationNotice | null = null;

/** Test hook: forget the held notice so cases don't leak into each other. */
export function _resetHeldFeedNoticeForTesting(): void {
  heldNotice = null;
}

function initialState(): UpdateUiState {
  return heldNotice ? { status: 'feed-deprecated', notice: heldNotice } : { status: 'idle' };
}

/** Open the website download page named by a feed-deprecation notice. */
export function openFeedDownloadPage(notice: FeedDeprecationNotice): void {
  void window.electronAPI.openExternal(notice.downloadUrl);
}

export interface Updater {
  state: UpdateUiState;
  /** Trigger a check; settles the discrete verdict. */
  check: () => Promise<void>;
  /** Start the download; progress + 'downloaded' arrive via the event stream. */
  download: () => Promise<void>;
  /** Quit and install a downloaded update. */
  install: () => void;
  /** Reset back to idle (e.g. when a dialog closes). */
  reset: () => void;
}

/**
 * Shared driver for the in-app auto-updater UI. Subscribes to the main-process
 * 'updater:event' stream for the async download lifecycle and exposes the
 * imperative check/download/install actions. Used by both Settings → Updates
 * and the About dialog so the state machine lives in one place.
 */
export function useUpdater(): Updater {
  // Intentionally per-instance (accepted, not a shared store): each consumer
  // (Sidebar, UpdateSettings) runs its own state machine, kept eventually
  // consistent via the 'updater:event' broadcast below. The discrete check()
  // verdict is deliberately instance-local. The one shared bit is the module-
  // level `heldNotice`: a surface mounted after launch has missed the
  // 'feed-deprecated' event, so it seeds its initial state from it. A shared
  // Zustand store isn't justified for the rest.
  const [state, setState] = useState<UpdateUiState>(initialState);

  // Stream the async download lifecycle; the discrete check verdict is settled
  // by check() below.
  useEffect(() => {
    return window.electronAPI.updater.onEvent((event) => {
      switch (event.kind) {
        case 'feed-deprecated':
          // Overrides any other state: nothing the feed offers can install.
          heldNotice = event.notice;
          setState((prev) =>
            prev.status === 'feed-deprecated' && prev.rechecking
              ? { status: 'feed-deprecated', notice: event.notice, rechecking: true }
              : { status: 'feed-deprecated', notice: event.notice },
          );
          break;
        case 'feed-restored':
          // The instance that is rechecking settles its own verdict in check().
          heldNotice = null;
          setState((prev) => (prev.status === 'feed-deprecated' && !prev.rechecking ? { status: 'idle' } : prev));
          break;
        case 'download-progress':
          setState((prev) =>
            prev.status === 'feed-deprecated' ? prev : { status: 'downloading', percent: Math.round(event.percent) },
          );
          break;
        case 'downloaded':
          setState((prev) =>
            prev.status === 'feed-deprecated' ? prev : { status: 'downloaded', version: event.version },
          );
          break;
        case 'error':
          setState((prev) => (prev.status === 'feed-deprecated' ? prev : { status: 'error', message: event.message }));
          break;
        case 'available':
          setState((prev) => (prev.status === 'idle' ? { status: 'available', version: event.version } : prev));
          break;
        // The scheduled check auto-downloads, so a consumer sitting on
        // 'available'/'up-to-date' will see progress then 'downloaded' arrive
        // over this stream and flip to the install CTA without a click.
      }
    });
  }, []);

  const check = async () => {
    setState((prev) => (prev.status === 'feed-deprecated' ? { ...prev, rechecking: true } : { status: 'checking' }));
    // A failed check cannot tell us the notice was withdrawn: stay deprecated.
    const failed = (message: string): UpdateUiState =>
      heldNotice ? { status: 'feed-deprecated', notice: heldNotice } : { status: 'error', message };
    try {
      const result = await window.electronAPI.updater.check();
      if (!result.success || !result.data) {
        setState(failed(result.error || 'Update check failed'));
        return;
      }
      if (!result.data.supported) {
        heldNotice = null;
        setState({ status: 'unsupported' });
      } else if (result.data.feedDeprecation) {
        heldNotice = result.data.feedDeprecation;
        setState({ status: 'feed-deprecated', notice: result.data.feedDeprecation });
      } else if (result.data.updateAvailable && result.data.latestVersion) {
        heldNotice = null;
        // A scheduled check may already have staged this version; then the
        // only step left is the restart.
        const staged = result.data.downloadedVersion === result.data.latestVersion;
        setState(
          staged
            ? { status: 'downloaded', version: result.data.latestVersion }
            : { status: 'available', version: result.data.latestVersion },
        );
      } else {
        heldNotice = null;
        setState({ status: 'up-to-date' });
      }
    } catch (error) {
      setState(failed(error instanceof Error ? error.message : 'Update check failed'));
    }
  };

  const download = async () => {
    setState({ status: 'downloading', percent: 0 });
    const result = await window.electronAPI.updater.download();
    if (!result.success) {
      setState({ status: 'error', message: result.error || 'Update download failed' });
    }
  };

  const install = () => {
    void window.electronAPI.updater.install();
  };

  const reset = () => setState(initialState());

  return { state, check, download, install, reset };
}
