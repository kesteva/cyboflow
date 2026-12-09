/**
 * Unit tests for AppUpdater's HTTP transport selection and its
 * network-service-crash detection.
 *
 * When Chromium's network service process dies mid-run, Electron's
 * main-process net sessions (including electron-updater's cached partition)
 * stay bound to the dead network context and every request fails with a bare
 * net::ERR_FAILED until relaunch. AppUpdater watches 'child-process-gone' and
 * swaps that opaque error for an actionable "relaunch Cyboflow" message.
 *
 * AppUpdater also swaps electron-updater's Chromium-backed HTTP executor for a
 * Node-backed one, keeping the original as a fallback for managed networks
 * where Node cannot reach the feed (OS proxy config, keychain-only roots).
 *
 * The real electron-updater module is mocked; `app` and the main window are
 * injected fakes, so no electron override is needed beyond the global setup.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import type { App, BrowserWindow } from 'electron';

const { mockAutoUpdater } = vi.hoisted(() => ({
  mockAutoUpdater: {
    autoDownload: true,
    autoInstallOnAppQuit: true,
    on: vi.fn(),
    checkForUpdates: vi.fn(),
    downloadUpdate: vi.fn(),
    quitAndInstall: vi.fn(),
    // electron-updater assigns this in its constructor; AppUpdater stashes it
    // and writes its own executor over the top.
    // ElectronHttpExecutor memoises its Session here; rebinding writes to it.
    httpExecutor: { kind: 'electron', cachedSession: { partition: 'electron-updater' } } as unknown,
  },
}));

const ELECTRON_EXECUTOR = mockAutoUpdater.httpExecutor;

/** A Node transport failure of the kind that should fall back to electron.net. */
function transportError(code: string): Error {
  return Object.assign(new Error(`request to updates.cyboflow.com failed: ${code}`), { code });
}

vi.mock('electron-updater', () => ({
  autoUpdater: mockAutoUpdater,
}));

// The global setup mock provides no `session`; AppUpdater needs fromPartition
// to rebind the fallback after a network-service crash. `app` and BrowserWindow
// are injected fakes here, so this replacement need only cover `session`.
vi.mock('electron', () => ({
  session: { fromPartition: vi.fn((partition: string) => ({ partition })) },
  app: {},
  BrowserWindow: vi.fn(),
}));

import { session } from 'electron';
const fromPartition = vi.mocked(session.fromPartition);

/** The partition names the fallback has been rebound onto, oldest first. */
function reboundPartitions(): string[] {
  return fromPartition.mock.calls.map((c) => c[0]);
}

/** The session the Electron executor would use for its next request. */
function electronCachedSession(): unknown {
  return (ELECTRON_EXECUTOR as { cachedSession?: unknown }).cachedSession;
}

import { AppUpdater, hasUpdateFeed, isNewerVersion } from '../appUpdater';
import { NodeHttpExecutor, isProxyOrCertTransportFailure } from '../nodeHttpExecutor';

const NETWORK_GONE = {
  type: 'Utility',
  serviceName: 'network.mojom.NetworkService',
  reason: 'crashed',
  exitCode: 1,
  name: 'Network Service',
};

function makeApp(currentVersion = '0.1.28') {
  const app = new EventEmitter() as EventEmitter & { isPackaged: boolean; getVersion: () => string };
  app.isPackaged = true;
  app.getVersion = () => currentVersion;
  return app;
}

function makeHarness(currentVersion = '0.1.28') {
  mockAutoUpdater.httpExecutor = ELECTRON_EXECUTOR;
  (ELECTRON_EXECUTOR as { cachedSession?: unknown }).cachedSession = {
    partition: 'electron-updater',
  };
  const app = makeApp(currentVersion);

  const send = vi.fn();
  const win = {
    isDestroyed: () => false,
    webContents: { send },
  } as unknown as BrowserWindow;

  const updater = new AppUpdater(app as unknown as App, () => win, undefined, 'darwin');
  updater.init();

  const lastEvent = () => send.mock.calls.at(-1)?.[1];
  return { app, updater, send, lastEvent };
}

describe('AppUpdater network-stack-lost handling', () => {
  beforeEach(() => {
    // init() schedules a delayed first check; keep it from firing mid-test.
    vi.useFakeTimers();
    vi.clearAllMocks();
  });

  it('emits the raw net error when the network service never crashed', async () => {
    const { updater, lastEvent } = makeHarness();
    mockAutoUpdater.checkForUpdates.mockRejectedValueOnce(new Error('net::ERR_FAILED'));

    const result = await updater.check();

    expect(result).toEqual({ supported: true, currentVersion: '0.1.28', updateAvailable: false });
    expect(lastEvent()).toEqual({ kind: 'error', message: 'net::ERR_FAILED' });
  });

  it('swaps net:: errors for a relaunch message after the network service crashes', async () => {
    const { app, updater, lastEvent } = makeHarness();
    app.emit('child-process-gone', {}, NETWORK_GONE);
    mockAutoUpdater.checkForUpdates.mockRejectedValueOnce(new Error('net::ERR_FAILED'));

    await updater.check();

    const event = lastEvent();
    expect(event.kind).toBe('error');
    expect(event.message).toContain('network process crashed');
    expect(event.message).toContain('relaunch Cyboflow');
    expect(event.message).not.toContain('net::ERR_FAILED');
  });

  it('applies the same swap to download failures', async () => {
    const { app, updater, lastEvent } = makeHarness();
    app.emit('child-process-gone', {}, NETWORK_GONE);
    mockAutoUpdater.downloadUpdate.mockRejectedValueOnce(new Error('net::ERR_CONNECTION_RESET'));

    await updater.download();

    expect(lastEvent().message).toContain('relaunch Cyboflow');
  });

  it('keeps non-net error messages verbatim even after a crash', async () => {
    const { app, updater, lastEvent } = makeHarness();
    app.emit('child-process-gone', {}, NETWORK_GONE);
    mockAutoUpdater.checkForUpdates.mockRejectedValueOnce(
      new Error('HttpError: 404 latest-mac.yml not found'),
    );

    await updater.check();

    expect(lastEvent()).toEqual({
      kind: 'error',
      message: 'HttpError: 404 latest-mac.yml not found',
    });
  });

  it('ignores clean exits and other utility services', async () => {
    const { app, updater, lastEvent } = makeHarness();
    app.emit('child-process-gone', {}, { ...NETWORK_GONE, reason: 'clean-exit' });
    app.emit(
      'child-process-gone',
      {},
      { ...NETWORK_GONE, serviceName: 'audio.mojom.AudioService' },
    );
    app.emit('child-process-gone', {}, { type: 'GPU', reason: 'crashed', exitCode: 5 });
    mockAutoUpdater.checkForUpdates.mockRejectedValueOnce(new Error('net::ERR_FAILED'));

    await updater.check();

    expect(lastEvent()).toEqual({ kind: 'error', message: 'net::ERR_FAILED' });
  });
});

/**
 * The updater runs on Node's http/https by default so that a Chromium
 * network-service crash cannot take update checks down with it. Node, however,
 * reads neither the OS proxy configuration nor the macOS keychain, so a managed
 * corporate machine can fail there and still succeed over electron.net — hence
 * the one-shot fallback these tests pin.
 */
describe('AppUpdater HTTP transport selection', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
  });

  it('installs the Node transport, keeping electron.net on standby', () => {
    makeHarness();
    expect(mockAutoUpdater.httpExecutor).toBeInstanceOf(NodeHttpExecutor);
  });

  it('leaves the stock transport alone when electron-updater exposes no slot', () => {
    // `httpExecutor` is undeclared on electron-updater's public type, so a
    // future version could rename it. Failing soft keeps updates working over
    // Chromium rather than throwing at boot.
    const slot = mockAutoUpdater as unknown as { httpExecutor?: unknown };
    delete slot.httpExecutor;
    try {
      new AppUpdater(makeApp() as unknown as App, () => null).init();
      expect('httpExecutor' in slot).toBe(false);
    } finally {
      mockAutoUpdater.httpExecutor = ELECTRON_EXECUTOR;
    }
  });

  it('retries over electron.net when Node hits a keychain-only root cert', async () => {
    const { updater } = makeHarness();
    mockAutoUpdater.checkForUpdates
      .mockRejectedValueOnce(transportError('UNABLE_TO_VERIFY_LEAF_SIGNATURE'))
      .mockResolvedValueOnce({ updateInfo: { version: '0.2.11' } });

    const result = await updater.check();

    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(mockAutoUpdater.httpExecutor).toBe(ELECTRON_EXECUTOR);
    expect(result).toMatchObject({ updateAvailable: true, latestVersion: '0.2.11' });
  });

  it('retries over electron.net when Node cannot reach a proxy-only network', async () => {
    const { updater } = makeHarness();
    mockAutoUpdater.checkForUpdates
      .mockRejectedValueOnce(transportError('ECONNREFUSED'))
      .mockResolvedValueOnce({ updateInfo: { version: '0.1.28' } });

    await updater.check();

    expect(mockAutoUpdater.httpExecutor).toBe(ELECTRON_EXECUTOR);
  });

  it('falls back on download failures too', async () => {
    const { updater } = makeHarness();
    mockAutoUpdater.downloadUpdate
      .mockRejectedValueOnce(transportError('ETIMEDOUT'))
      .mockResolvedValueOnce(undefined);

    await updater.download();

    expect(mockAutoUpdater.downloadUpdate).toHaveBeenCalledTimes(2);
    expect(mockAutoUpdater.httpExecutor).toBe(ELECTRON_EXECUTOR);
  });

  it('is sticky: a machine that needs electron.net does not retry Node again', async () => {
    const { updater } = makeHarness();
    mockAutoUpdater.checkForUpdates
      .mockRejectedValueOnce(transportError('ECONNREFUSED'))
      .mockResolvedValueOnce({ updateInfo: { version: '0.1.28' } })
      .mockResolvedValueOnce({ updateInfo: { version: '0.1.28' } });

    await updater.check();
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);

    await updater.check();
    // One more call, not two: the second check went straight to electron.net.
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(3);
  });

  it('does not fall back for an HTTP status — the transport was fine', async () => {
    const { updater, lastEvent } = makeHarness();
    const httpError = Object.assign(new Error('404 latest-mac.yml not found'), {
      statusCode: 404,
      // A status error can still carry a code; the status must win.
      code: 'ECONNRESET',
    });
    mockAutoUpdater.checkForUpdates.mockRejectedValueOnce(httpError);

    await updater.check();

    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(mockAutoUpdater.httpExecutor).toBeInstanceOf(NodeHttpExecutor);
    expect(lastEvent()).toEqual({
      kind: 'error',
      message: '404 latest-mac.yml not found',
    });
  });

  it('rebinds onto a post-crash session when falling back after a crash', async () => {
    // A proxy-dependent machine that ALSO lost its network service: switching to
    // electron.net is right, but its stock session is poisoned, so the switch has
    // to carry a partition minted after the crash.
    const { app, updater } = makeHarness();
    app.emit('child-process-gone', {}, NETWORK_GONE);
    mockAutoUpdater.checkForUpdates
      .mockRejectedValueOnce(transportError('ECONNREFUSED'))
      .mockResolvedValueOnce({ updateInfo: { version: '0.1.28' } });

    await updater.check();

    expect(mockAutoUpdater.httpExecutor).toBe(ELECTRON_EXECUTOR);
    expect(reboundPartitions()).toEqual(['electron-updater-r1']);
    expect(electronCachedSession()).toEqual({ partition: 'electron-updater-r1' });
  });

  it('recovers a crash that lands while already on electron.net', async () => {
    const { app, updater } = makeHarness();
    // Fall back first (pre-crash), so the executor holds the stock session...
    mockAutoUpdater.checkForUpdates
      .mockRejectedValueOnce(transportError('ECONNREFUSED'))
      .mockResolvedValueOnce({ updateInfo: { version: '0.1.28' } });
    await updater.check();
    expect(reboundPartitions()).toEqual([]);

    // ...then lose the network service underneath it.
    app.emit('child-process-gone', {}, NETWORK_GONE);
    mockAutoUpdater.checkForUpdates
      .mockRejectedValueOnce(new Error('net::ERR_FAILED'))
      .mockResolvedValueOnce({ updateInfo: { version: '0.2.11' } });

    const result = await updater.check();

    expect(reboundPartitions()).toEqual(['electron-updater-r1']);
    expect(result).toMatchObject({ updateAvailable: true, latestVersion: '0.2.11' });
  });

  it('mints a distinct partition per crash', async () => {
    // A partition is poisoned by USE, so the one that rescued the first crash is
    // itself dead after the second; reusing its name would return that object.
    const { app, updater } = makeHarness();
    mockAutoUpdater.checkForUpdates
      .mockRejectedValueOnce(transportError('ECONNREFUSED'))
      .mockResolvedValueOnce({ updateInfo: { version: '0.1.28' } });
    await updater.check();

    for (const expected of ['electron-updater-r1', 'electron-updater-r2']) {
      app.emit('child-process-gone', {}, NETWORK_GONE);
      mockAutoUpdater.checkForUpdates
        .mockRejectedValueOnce(new Error('net::ERR_FAILED'))
        .mockResolvedValueOnce({ updateInfo: { version: '0.1.28' } });
      await updater.check();
      expect(reboundPartitions().at(-1)).toBe(expected);
    }
    expect(reboundPartitions()).toEqual(['electron-updater-r1', 'electron-updater-r2']);
  });

  it('gives up — and says relaunch — when rebinding does not help', async () => {
    // Reachable only from electron.net: Node never emits a net:: error, so a
    // rebind can only ever be attempted for a session already on that stack.
    const { app, updater, lastEvent } = makeHarness();
    mockAutoUpdater.checkForUpdates
      .mockRejectedValueOnce(transportError('ECONNREFUSED'))
      .mockResolvedValueOnce({ updateInfo: { version: '0.1.28' } });
    await updater.check();
    mockAutoUpdater.checkForUpdates.mockReset();

    app.emit('child-process-gone', {}, NETWORK_GONE);
    mockAutoUpdater.checkForUpdates.mockRejectedValue(new Error('net::ERR_FAILED'));

    await updater.check();

    // One attempt, one rebound attempt, then stop — a rebound session that
    // still fails is reporting a real error, not a stale binding.
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(reboundPartitions()).toEqual(['electron-updater-r1']);
    expect(lastEvent().message).toContain('relaunch Cyboflow');
  });

  it('does not rebind when the network service never died', async () => {
    const { updater } = makeHarness();
    mockAutoUpdater.checkForUpdates
      .mockRejectedValueOnce(transportError('ECONNREFUSED'))
      .mockResolvedValueOnce({ updateInfo: { version: '0.1.28' } });

    await updater.check();

    expect(mockAutoUpdater.httpExecutor).toBe(ELECTRON_EXECUTOR);
    expect(reboundPartitions()).toEqual([]);
    expect(electronCachedSession()).toEqual({ partition: 'electron-updater' });
  });

  it('classifies only proxy/cert transport failures as fallback-worthy', () => {
    expect(isProxyOrCertTransportFailure(transportError('SELF_SIGNED_CERT_IN_CHAIN'))).toBe(true);
    expect(isProxyOrCertTransportFailure(transportError('ENOTFOUND'))).toBe(true);
    // A checksum mismatch is not a transport problem.
    expect(isProxyOrCertTransportFailure(new Error('sha512 mismatch'))).toBe(false);
    expect(isProxyOrCertTransportFailure(transportError('EACCES'))).toBe(false);
    expect(isProxyOrCertTransportFailure('not an error')).toBe(false);
  });
});

/**
 * The update feed can legitimately sit BEHIND the installed build — a dev build
 * ahead of the published dev feed, or a stable feed rolled back. electron-updater
 * refuses to stage a downgrade, so advertising one arms a Download button that
 * can only fail with "Please check update first". Regression guard for a
 * `latest !== current` check that treated any difference as an update.
 */
// ---------------------------------------------------------------------------
// Platform gate. `publish:r2` maintains a feed for macOS (latest-mac.yml) and
// Windows (latest.yml) under the same <variant>/ prefix; nothing else ships, so
// the updater must stay inert there rather than ENOENT on every interval.
// ---------------------------------------------------------------------------

describe('AppUpdater platform gate', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mockAutoUpdater.httpExecutor = ELECTRON_EXECUTOR;
  });

  it.each(['darwin', 'win32'] as const)('is supported on %s', async (platform) => {
    mockAutoUpdater.checkForUpdates.mockResolvedValue({ updateInfo: { version: '0.1.28' } });
    const updater = new AppUpdater(makeApp() as unknown as App, () => null, undefined, platform);
    updater.init();
    expect(mockAutoUpdater.on).toHaveBeenCalled();
    const result = await updater.check();
    expect(result.supported).toBe(true);
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it('is inert on linux: no events wired, check reports unsupported', async () => {
    const updater = new AppUpdater(makeApp() as unknown as App, () => null, undefined, 'linux');
    updater.init();
    expect(mockAutoUpdater.on).not.toHaveBeenCalled();
    await expect(updater.check()).resolves.toEqual({
      supported: false,
      currentVersion: '0.1.28',
      updateAvailable: false,
    });
    expect(mockAutoUpdater.checkForUpdates).not.toHaveBeenCalled();
  });

  it('hasUpdateFeed names exactly the platforms publish:r2 serves', () => {
    expect(hasUpdateFeed('darwin')).toBe(true);
    expect(hasUpdateFeed('win32')).toBe(true);
    expect(hasUpdateFeed('linux')).toBe(false);
  });
});

describe('AppUpdater version comparison', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
  });

  it('does not offer an update when the feed is behind the installed build', async () => {
    const { updater } = makeHarness('0.2.5');
    mockAutoUpdater.checkForUpdates.mockResolvedValueOnce({ updateInfo: { version: '0.2.4' } });

    expect(await updater.check()).toEqual({
      supported: true,
      currentVersion: '0.2.5',
      updateAvailable: false,
      latestVersion: '0.2.4',
    });
  });

  it('offers an update when the feed is ahead', async () => {
    const { updater } = makeHarness('0.2.5');
    mockAutoUpdater.checkForUpdates.mockResolvedValueOnce({ updateInfo: { version: '0.2.6' } });

    expect(await updater.check()).toMatchObject({ updateAvailable: true, latestVersion: '0.2.6' });
  });

  it('reports up-to-date when the feed matches', async () => {
    const { updater } = makeHarness('0.2.5');
    mockAutoUpdater.checkForUpdates.mockResolvedValueOnce({ updateInfo: { version: '0.2.5' } });

    expect(await updater.check()).toMatchObject({ updateAvailable: false });
  });

  it('compares numerically, not lexically', () => {
    // The bug this guards is not only ordering: '0.2.10' vs '0.2.9' sorts wrong
    // as strings, so a lexical fix would regress a real double-digit patch bump.
    expect(isNewerVersion('0.2.10', '0.2.9')).toBe(true);
    expect(isNewerVersion('0.2.9', '0.2.10')).toBe(false);
    expect(isNewerVersion('0.10.0', '0.9.9')).toBe(true);
    expect(isNewerVersion('1.0.0', '0.99.99')).toBe(true);
  });

  it('falls back to inequality for versions it cannot parse', () => {
    // Unfamiliar formats stay offerable rather than becoming silently
    // unreachable.
    expect(isNewerVersion('nightly', '0.2.5')).toBe(true);
    expect(isNewerVersion('0.2.5', '0.2.5')).toBe(false);
  });

  // The dev feed publishes `<next-patch>-dev.<run>` from every push to main
  // (.github/workflows/dev-release.yml). The installed Dev app must move
  // forward through those, never be offered the one it already has or an
  // older one the feed rolled back to.
  it('orders prerelease suffixes per semver, release above prerelease', () => {
    expect(isNewerVersion('0.4.3-dev.12', '0.4.3-dev.9')).toBe(true);
    expect(isNewerVersion('0.4.3-dev.9', '0.4.3-dev.12')).toBe(false);
    expect(isNewerVersion('0.4.3-dev.9', '0.4.3-dev.9')).toBe(false);
    expect(isNewerVersion('0.4.3-dev.1', '0.4.2')).toBe(true);
    expect(isNewerVersion('0.4.3', '0.4.3-dev.40')).toBe(true);
    expect(isNewerVersion('0.4.3-dev.40', '0.4.3')).toBe(false);
    expect(isNewerVersion('0.2.5-rc.1', '0.2.5')).toBe(false);
    expect(isNewerVersion('0.4.3-dev.2', '0.4.3-alpha.9')).toBe(true); // lexical on the tag
    expect(isNewerVersion('0.4.3-dev.10', '0.4.3-dev.9')).toBe(true); // numeric, not lexical
  });
});

describe('AppUpdater scheduled checks', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // Earlier describes build harnesses whose boot timers never fire; drop
    // them so advancing the clock here counts only this test's schedule.
    vi.clearAllTimers();
    vi.clearAllMocks();
  });

  /** Fire the electron-updater event handler AppUpdater registered for `name`. */
  function fireUpdaterEvent(name: string, payload: unknown): void {
    const handler = mockAutoUpdater.on.mock.calls.find((c) => c[0] === name)?.[1] as
      | ((p: unknown) => void)
      | undefined;
    if (!handler) throw new Error(`no handler registered for ${name}`);
    handler(payload);
  }

  /** Run the boot-time check and let its async chain settle. */
  async function bootCheck(): Promise<void> {
    await vi.advanceTimersByTimeAsync(8_000);
  }

  it('auto-downloads when the boot-time check finds a newer version', async () => {
    makeHarness('0.2.5');
    mockAutoUpdater.checkForUpdates.mockResolvedValue({ updateInfo: { version: '0.2.6' } });
    mockAutoUpdater.downloadUpdate.mockResolvedValue(undefined);

    await bootCheck();

    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(mockAutoUpdater.downloadUpdate).toHaveBeenCalledTimes(1);
  });

  it('does not download when the feed is not ahead', async () => {
    makeHarness('0.2.5');
    mockAutoUpdater.checkForUpdates.mockResolvedValue({ updateInfo: { version: '0.2.5' } });

    await bootCheck();

    expect(mockAutoUpdater.downloadUpdate).not.toHaveBeenCalled();
  });

  it('re-checks once a day for as long as the app stays open', async () => {
    makeHarness('0.2.5');
    mockAutoUpdater.checkForUpdates.mockResolvedValue({ updateInfo: { version: '0.2.5' } });

    await bootCheck();
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1_000);
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(2 * 24 * 60 * 60 * 1_000);
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(4);
  });

  it('does not re-download a version it already staged', async () => {
    const { updater } = makeHarness('0.2.5');
    mockAutoUpdater.checkForUpdates.mockResolvedValue({ updateInfo: { version: '0.2.6' } });
    mockAutoUpdater.downloadUpdate.mockImplementation(async () => {
      fireUpdaterEvent('update-downloaded', { version: '0.2.6' });
    });

    await bootCheck();
    expect(mockAutoUpdater.downloadUpdate).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1_000);
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(mockAutoUpdater.downloadUpdate).toHaveBeenCalledTimes(1);

    // A later manual check reports the staged version so the UI can offer the
    // restart directly.
    expect(await updater.check()).toMatchObject({
      updateAvailable: true,
      latestVersion: '0.2.6',
      downloadedVersion: '0.2.6',
    });
  });

  it('downloads again when the feed moves past the staged version', async () => {
    makeHarness('0.2.5');
    mockAutoUpdater.checkForUpdates.mockResolvedValueOnce({ updateInfo: { version: '0.2.6' } });
    mockAutoUpdater.downloadUpdate.mockImplementationOnce(async () => {
      fireUpdaterEvent('update-downloaded', { version: '0.2.6' });
    });
    await bootCheck();

    mockAutoUpdater.checkForUpdates.mockResolvedValueOnce({ updateInfo: { version: '0.2.7' } });
    mockAutoUpdater.downloadUpdate.mockResolvedValueOnce(undefined);
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1_000);

    expect(mockAutoUpdater.downloadUpdate).toHaveBeenCalledTimes(2);
  });

  it('coalesces a manual download into one already in flight', async () => {
    const { updater } = makeHarness('0.2.5');
    let finish: () => void = () => undefined;
    mockAutoUpdater.downloadUpdate.mockImplementationOnce(
      () => new Promise<void>((resolve) => { finish = resolve; }),
    );

    const first = updater.download();
    await updater.download();
    expect(mockAutoUpdater.downloadUpdate).toHaveBeenCalledTimes(1);

    finish();
    await first;
    // Once settled, the next request goes through again.
    mockAutoUpdater.downloadUpdate.mockResolvedValueOnce(undefined);
    await updater.download();
    expect(mockAutoUpdater.downloadUpdate).toHaveBeenCalledTimes(2);
  });

  it('surfaces a failed scheduled download as an error event without throwing', async () => {
    const { lastEvent } = makeHarness('0.2.5');
    mockAutoUpdater.checkForUpdates.mockResolvedValue({ updateInfo: { version: '0.2.6' } });
    mockAutoUpdater.downloadUpdate.mockRejectedValue(new Error('HTTP 503'));

    await bootCheck();

    expect(lastEvent()).toEqual({ kind: 'error', message: 'HTTP 503' });
  });
});

describe('AppUpdater feed-status deprecation', () => {
  const FEED = { url: 'https://updates.cyboflow.com/stable/feed-status.json', defaultDownloadUrl: 'https://cyboflow.com/download' };
  const body = (...deprecations: unknown[]) => JSON.stringify({ schemaVersion: 1, deprecations });
  const notice = { before: '0.5.5', downloadUrl: FEED.defaultDownloadUrl };
  let nodeRequest: ReturnType<typeof vi.spyOn>;

  function makeFeedHarness(opts: { version?: string; platform?: NodeJS.Platform; withFeed?: boolean } = {}) {
    mockAutoUpdater.httpExecutor = ELECTRON_EXECUTOR;
    const app = makeApp(opts.version ?? '0.5.4');
    const send = vi.fn();
    const win = { isDestroyed: () => false, webContents: { send } } as unknown as BrowserWindow;
    const updater = new AppUpdater(
      app as unknown as App,
      () => win,
      undefined,
      opts.platform ?? 'darwin',
      opts.withFeed === false ? null : FEED,
    );
    updater.init();
    return { updater, send };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    nodeRequest = vi.spyOn(NodeHttpExecutor.prototype, 'request');
    mockAutoUpdater.checkForUpdates.mockResolvedValue({ updateInfo: { version: '0.5.4' } });
    (ELECTRON_EXECUTOR as { request?: unknown }).request = vi.fn();
  });

  afterEach(() => {
    nodeRequest.mockRestore();
    delete (ELECTRON_EXECUTOR as { request?: unknown }).request;
  });

  it('never fetches the feed status when the feature is off', async () => {
    const { updater } = makeFeedHarness({ withFeed: false });
    const result = await updater.check();
    expect(nodeRequest).not.toHaveBeenCalled();
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(result).not.toHaveProperty('feedDeprecation');
  });

  it('skips electron-updater and emits when a notice applies', async () => {
    nodeRequest.mockResolvedValue(body({ before: '0.5.5' }));
    const { updater, send } = makeFeedHarness();
    const result = await updater.check();
    expect(result).toEqual({
      supported: true,
      currentVersion: '0.5.4',
      updateAvailable: false,
      feedDeprecation: notice,
    });
    expect(mockAutoUpdater.checkForUpdates).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith('updater:event', { kind: 'feed-deprecated', notice });
    expect(nodeRequest.mock.calls[0][0]).toMatchObject({
      hostname: 'updates.cyboflow.com',
      path: '/stable/feed-status.json',
    });
  });

  it('checks normally when the notice does not apply', async () => {
    nodeRequest.mockResolvedValue(body({ before: '0.5.4' }));
    const a = makeFeedHarness();
    expect(await a.updater.check()).not.toHaveProperty('feedDeprecation');
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);

    nodeRequest.mockResolvedValue(body({ before: '0.9.0', platforms: ['win32'] }));
    const b = makeFeedHarness({ platform: 'darwin' });
    expect(await b.updater.check()).not.toHaveProperty('feedDeprecation');
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
  });

  it('treats a 404 as "no notice" and clears a held one', async () => {
    nodeRequest.mockResolvedValueOnce(body({ before: '0.5.5' }));
    const { updater } = makeFeedHarness();
    expect(await updater.check()).toHaveProperty('feedDeprecation');
    nodeRequest.mockRejectedValueOnce(Object.assign(new Error('404 Not Found'), { statusCode: 404 }));
    const result = await updater.check();
    expect(result).not.toHaveProperty('feedDeprecation');
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it('emits feed-restored when a held notice is withdrawn, then checks normally', async () => {
    nodeRequest.mockResolvedValueOnce(body({ before: '0.5.5' }));
    const { updater, send } = makeFeedHarness();
    await updater.check();
    send.mockClear();
    nodeRequest.mockRejectedValueOnce(Object.assign(new Error('404 Not Found'), { statusCode: 404 }));
    const result = await updater.check();
    expect(send).toHaveBeenCalledWith('updater:event', { kind: 'feed-restored' });
    expect(result).not.toHaveProperty('feedDeprecation');
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it('does not emit feed-restored on a non-404 failure with a held notice', async () => {
    nodeRequest.mockResolvedValueOnce(body({ before: '0.5.5' }));
    const { updater, send } = makeFeedHarness();
    await updater.check();
    send.mockClear();
    nodeRequest.mockRejectedValueOnce(Object.assign(new Error('503'), { statusCode: 503 }));
    await updater.check();
    expect(send).not.toHaveBeenCalledWith('updater:event', { kind: 'feed-restored' });
  });

  it('does not emit feed-restored when there was never a notice', async () => {
    nodeRequest.mockRejectedValue(Object.assign(new Error('404 Not Found'), { statusCode: 404 }));
    const { updater, send } = makeFeedHarness();
    await updater.check();
    expect(send).not.toHaveBeenCalledWith('updater:event', { kind: 'feed-restored' });
  });

  it('keeps a held notice across a non-404 failure', async () => {
    nodeRequest.mockResolvedValueOnce(body({ before: '0.5.5' }));
    const { updater } = makeFeedHarness();
    await updater.check();
    nodeRequest.mockRejectedValueOnce(Object.assign(new Error('503'), { statusCode: 503 }));
    const result = await updater.check();
    expect(result.feedDeprecation).toEqual(notice);
    expect(mockAutoUpdater.checkForUpdates).not.toHaveBeenCalled();
  });

  it('proceeds normally on a failure when no notice is held', async () => {
    nodeRequest.mockRejectedValue(Object.assign(new Error('503'), { statusCode: 503 }));
    const { updater } = makeFeedHarness();
    const result = await updater.check();
    expect(result).not.toHaveProperty('feedDeprecation');
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it('does not download under a notice, re-emitting it instead', async () => {
    nodeRequest.mockResolvedValue(body({ before: '0.5.5' }));
    const { updater, send } = makeFeedHarness();
    await updater.check();
    send.mockClear();
    await updater.download();
    expect(mockAutoUpdater.downloadUpdate).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith('updater:event', { kind: 'feed-deprecated', notice });
  });

  it('falls back to electron.net when the status fetch hits a proxy failure', async () => {
    nodeRequest.mockRejectedValue(transportError('UNABLE_TO_VERIFY_LEAF_SIGNATURE'));
    const electronRequest = vi.fn().mockResolvedValue(body({ before: '0.5.5' }));
    (ELECTRON_EXECUTOR as { request?: unknown }).request = electronRequest;
    const { updater } = makeFeedHarness();
    const result = await updater.check();
    expect(electronRequest).toHaveBeenCalledTimes(1);
    expect(result.feedDeprecation).toEqual(notice);
  });
});
