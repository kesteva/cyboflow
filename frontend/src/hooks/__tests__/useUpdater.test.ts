/**
 * useUpdater — the renderer state machine over the main-process auto-updater.
 *
 * The scheduled (boot/daily) check in the main process auto-downloads whatever
 * it finds, so the hook has to reach 'downloaded' by two routes: the async
 * 'updater:event' stream (progress → downloaded) and a discrete check() whose
 * result says the version is already staged. Both land the CTA on install.
 */
import { renderHook, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { UpdaterEvent, UpdateCheckResult } from '../../../../shared/types/updater';
import type { FeedDeprecationNotice } from '../../../../shared/types/updater';
import { useUpdater, openFeedDownloadPage, _resetHeldFeedNoticeForTesting } from '../useUpdater';

let emit: (event: UpdaterEvent) => void = () => undefined;
const openExternal = vi.fn().mockResolvedValue(undefined);
const notice: FeedDeprecationNotice = { before: '0.6.0', downloadUrl: 'https://cyboflow.com/download' };
const check = vi.fn<() => Promise<{ success: boolean; data?: UpdateCheckResult; error?: string }>>();

beforeEach(() => {
  _resetHeldFeedNoticeForTesting();
  check.mockReset();
  openExternal.mockClear();
  Object.defineProperty(window, 'electronAPI', {
    writable: true,
    value: {
      updater: {
        onEvent: (cb: (event: UpdaterEvent) => void) => {
          emit = cb;
          return () => undefined;
        },
        check,
        download: vi.fn().mockResolvedValue({ success: true }),
        install: vi.fn(),
      },
      openExternal,
    },
  });
});

describe('useUpdater', () => {
  it('follows an unattended download from the event stream to the install CTA', () => {
    const { result } = renderHook(() => useUpdater());
    expect(result.current.state).toEqual({ status: 'idle' });

    act(() => emit({ kind: 'available', version: '0.2.6' }));
    expect(result.current.state).toEqual({ status: 'available', version: '0.2.6' });

    act(() =>
      emit({ kind: 'download-progress', percent: 42.4, transferred: 1, total: 2, bytesPerSecond: 1 }),
    );
    expect(result.current.state).toEqual({ status: 'downloading', percent: 42 });

    act(() => emit({ kind: 'downloaded', version: '0.2.6' }));
    expect(result.current.state).toEqual({ status: 'downloaded', version: '0.2.6' });
  });

  it('reports a version the main process already staged as downloaded, not available', async () => {
    check.mockResolvedValue({
      success: true,
      data: {
        supported: true,
        currentVersion: '0.2.5',
        updateAvailable: true,
        latestVersion: '0.2.6',
        downloadedVersion: '0.2.6',
      },
    });
    const { result } = renderHook(() => useUpdater());

    await act(() => result.current.check());
    expect(result.current.state).toEqual({ status: 'downloaded', version: '0.2.6' });
  });

  it('still offers the download when a staged version is stale', async () => {
    check.mockResolvedValue({
      success: true,
      data: {
        supported: true,
        currentVersion: '0.2.5',
        updateAvailable: true,
        latestVersion: '0.2.7',
        downloadedVersion: '0.2.6',
      },
    });
    const { result } = renderHook(() => useUpdater());

    await act(() => result.current.check());
    expect(result.current.state).toEqual({ status: 'available', version: '0.2.7' });
  });

  describe('feed deprecation', () => {
    it('feed-deprecated event overrides any state', () => {
      const { result } = renderHook(() => useUpdater());
      act(() => emit({ kind: 'available', version: '0.2.6' }));
      act(() => emit({ kind: 'feed-deprecated', notice }));
      expect(result.current.state).toEqual({ status: 'feed-deprecated', notice });
    });

    it('check() result with feedDeprecation lands in feed-deprecated', async () => {
      check.mockResolvedValue({
        success: true,
        data: { supported: true, currentVersion: '0.5.0', updateAvailable: false, feedDeprecation: notice },
      });
      const { result } = renderHook(() => useUpdater());
      await act(() => result.current.check());
      expect(result.current.state).toEqual({ status: 'feed-deprecated', notice });
    });

    it('stays feed-deprecated through error/available/progress/downloaded events', () => {
      const { result } = renderHook(() => useUpdater());
      act(() => emit({ kind: 'feed-deprecated', notice }));
      const expected = { status: 'feed-deprecated', notice };
      act(() => emit({ kind: 'error', message: 'boom' }));
      expect(result.current.state).toEqual(expected);
      act(() => emit({ kind: 'available', version: '0.9.0' }));
      expect(result.current.state).toEqual(expected);
      act(() =>
        emit({ kind: 'download-progress', percent: 10, transferred: 1, total: 2, bytesPerSecond: 1 }),
      );
      expect(result.current.state).toEqual(expected);
      act(() => emit({ kind: 'downloaded', version: '0.9.0' }));
      expect(result.current.state).toEqual(expected);
    });

    it('a later check() without feedDeprecation leaves the state', async () => {
      const { result } = renderHook(() => useUpdater());
      act(() => emit({ kind: 'feed-deprecated', notice }));
      check.mockResolvedValue({
        success: true,
        data: { supported: true, currentVersion: '0.5.0', updateAvailable: false },
      });
      await act(() => result.current.check());
      expect(result.current.state).toEqual({ status: 'up-to-date' });
    });

    it('openFeedDownloadPage opens the notice URL externally', () => {
      openFeedDownloadPage(notice);
      expect(openExternal).toHaveBeenCalledWith('https://cyboflow.com/download');
    });
  });

  describe('feed-deprecated lifecycle', () => {
    it('a hook mounted after another learned of a notice starts deprecated', () => {
      const first = renderHook(() => useUpdater());
      act(() => emit({ kind: 'feed-deprecated', notice }));
      expect(first.result.current.state).toEqual({ status: 'feed-deprecated', notice });
      const second = renderHook(() => useUpdater());
      expect(second.result.current.state).toEqual({ status: 'feed-deprecated', notice });
    });

    it('reset() returns to feed-deprecated while a notice is held', () => {
      const { result } = renderHook(() => useUpdater());
      act(() => emit({ kind: 'feed-deprecated', notice }));
      act(() => result.current.reset());
      expect(result.current.state).toEqual({ status: 'feed-deprecated', notice });
    });

    it('check() from deprecated is rechecking in flight and settles up-to-date without a notice', async () => {
      let resolve: (v: { success: boolean; data: UpdateCheckResult }) => void = () => undefined;
      check.mockReturnValue(new Promise((r) => { resolve = r; }));
      const { result } = renderHook(() => useUpdater());
      act(() => emit({ kind: 'feed-deprecated', notice }));
      let pending: Promise<void> = Promise.resolve();
      act(() => { pending = result.current.check(); });
      expect(result.current.state).toEqual({ status: 'feed-deprecated', notice, rechecking: true });
      await act(async () => {
        resolve({ success: true, data: { supported: true, currentVersion: '0.5.0', updateAvailable: false } });
        await pending;
      });
      expect(result.current.state).toEqual({ status: 'up-to-date' });
    });

    it('a failed check from deprecated stays deprecated', async () => {
      check.mockResolvedValue({ success: false, error: 'offline' });
      const { result } = renderHook(() => useUpdater());
      act(() => emit({ kind: 'feed-deprecated', notice }));
      await act(() => result.current.check());
      expect(result.current.state).toEqual({ status: 'feed-deprecated', notice });
    });

    it('a feed-restored event returns a deprecated instance to idle', () => {
      const { result } = renderHook(() => useUpdater());
      act(() => emit({ kind: 'feed-deprecated', notice }));
      act(() => emit({ kind: 'feed-restored' }));
      expect(result.current.state).toEqual({ status: 'idle' });
    });
  });
});
