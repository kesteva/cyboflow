// Shared contract for the in-app auto-updater (electron-updater). Lives in
// shared/ so the main-process service (main/src/services/appUpdater.ts) and the
// renderer (preload + electron.d.ts + UI) reference ONE definition — per the
// no-dual-declaration rule in CODE-PATTERNS.md. The renderer subscribes to UpdaterEvent
// over the 'updater:event' IPC channel and drives check/download/install via
// the updater IPC handlers.

/**
 * The update feed has been declared unable to update THIS build — a signing
 * identity changed, or something else broke in-place updates for every version
 * below `before`. Published out-of-band as `<variant>/feed-status.json` next to
 * the update manifest (see docs/UPDATES.md → "Deprecating the feed"); the main
 * process resolves it against the installed version and platform, so a notice
 * reaching the renderer always applies to this install. The only way forward
 * is a manual download from the website.
 */
export interface FeedDeprecationNotice {
  /** Installed versions strictly below this one cannot auto-update. */
  before: string;
  /** Operator-written explanation, plain text. Absent → the UI's default copy. */
  message?: string;
  /**
   * Where to download the current installer. Always present and always an
   * https URL on cyboflow.com: the main process validates the published value
   * and substitutes the variant's download page when it is missing or foreign.
   */
  downloadUrl: string;
}

/**
 * Push-events the main process emits to the renderer as the update lifecycle
 * progresses. Discriminated on `kind` so the UI can switch exhaustively.
 */
export type UpdaterEvent =
  | { kind: 'feed-deprecated'; notice: FeedDeprecationNotice }
  /**
   * Emitted when a previously held feed-deprecation notice no longer applies
   * (withdrawn), so every renderer surface leaves the deprecated state.
   */
  | { kind: 'feed-restored' }
  | { kind: 'checking' }
  | { kind: 'available'; version: string; releaseDate?: string; releaseNotes?: string }
  | { kind: 'not-available'; version: string }
  | {
      kind: 'download-progress';
      percent: number;
      transferred: number;
      total: number;
      bytesPerSecond: number;
    }
  | { kind: 'downloaded'; version: string }
  | { kind: 'error'; message: string };

/**
 * Synchronous result of a manual `updater:check` request — the immediate
 * answer for "is there an update?". Progress/availability also arrive as
 * UpdaterEvents, but this lets a caller (e.g. the About dialog button) await a
 * direct verdict. `supported` is false in dev / unpackaged builds where the
 * updater is a no-op.
 */
export interface UpdateCheckResult {
  supported: boolean;
  currentVersion: string;
  updateAvailable: boolean;
  latestVersion?: string;
  /**
   * The version a scheduled (boot/daily) check already downloaded and staged
   * this session, if any. Lets a later manual check — or a freshly mounted
   * consumer — render "Restart to update" directly instead of re-offering the
   * download.
   */
  downloadedVersion?: string;
  /**
   * Set when the feed is deprecated for this build. The updater then skips the
   * feed entirely (`updateAvailable` is false, nothing is downloaded) and the
   * UI must send the user to `feedDeprecation.downloadUrl` instead.
   */
  feedDeprecation?: FeedDeprecationNotice;
}
