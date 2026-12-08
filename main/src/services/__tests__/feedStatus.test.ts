import { describe, it, expect } from 'vitest';

// appUpdater imports electron at module scope; stub just what it touches.
import { vi } from 'vitest';
vi.mock('electron', () => ({ session: { fromPartition: vi.fn() }, app: {}, BrowserWindow: vi.fn() }));
vi.mock('electron-updater', () => ({ autoUpdater: {} }));

import { isNewerVersion } from '../appUpdater';
import {
  FEED_STATUS_FILENAME,
  defaultDownloadUrl,
  feedStatusUrl,
  resolveFeedDeprecation,
} from '../feedStatus';

const DEFAULT_URL = 'https://cyboflow.com/download';

function resolve(
  body: unknown,
  currentVersion = '0.5.4',
  platform: NodeJS.Platform = 'darwin',
) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  return resolveFeedDeprecation(
    raw,
    { currentVersion, platform, defaultDownloadUrl: DEFAULT_URL },
    isNewerVersion,
  );
}

const feed = (...deprecations: unknown[]) => ({ schemaVersion: 1, deprecations });

describe('feedStatus urls', () => {
  it('builds per-variant urls', () => {
    expect(FEED_STATUS_FILENAME).toBe('feed-status.json');
    expect(feedStatusUrl('stable')).toBe('https://updates.cyboflow.com/stable/feed-status.json');
    expect(feedStatusUrl('dev')).toBe('https://updates.cyboflow.com/dev/feed-status.json');
    expect(defaultDownloadUrl('stable')).toBe('https://cyboflow.com/download');
    expect(defaultDownloadUrl('dev')).toBe('https://cyboflow.com/dev');
  });
});

describe('resolveFeedDeprecation', () => {
  it('returns null for garbage, wrong shapes and unknown schema versions', () => {
    expect(resolve('')).toBeNull();
    expect(resolve('not json')).toBeNull();
    expect(resolve('<html>404</html>')).toBeNull();
    expect(resolve('null')).toBeNull();
    expect(resolve('[]')).toBeNull();
    expect(resolve('42')).toBeNull();
    expect(resolve({})).toBeNull();
    expect(resolve({ deprecations: 'x' })).toBeNull();
    expect(resolve({ schemaVersion: 2, deprecations: [{ before: '9.0.0' }] })).toBeNull();
    expect(resolve({ schemaVersion: '1', deprecations: [{ before: '9.0.0' }] })).toBeNull();
  });

  it('accepts an absent schemaVersion', () => {
    expect(resolve({ deprecations: [{ before: '9.0.0' }] })?.before).toBe('9.0.0');
  });

  it('matches strictly below the threshold only', () => {
    expect(resolve(feed({ before: '0.5.5' }), '0.5.4')).toEqual({
      before: '0.5.5',
      downloadUrl: DEFAULT_URL,
    });
    expect(resolve(feed({ before: '0.5.5' }), '0.5.5')).toBeNull();
    expect(resolve(feed({ before: '0.5.5' }), '0.6.0')).toBeNull();
  });

  it('handles prereleases', () => {
    expect(resolve(feed({ before: '0.5.4' }), '0.5.4-dev.48')).not.toBeNull();
    const f = feed({ before: '0.5.4-dev.50' });
    expect(resolve(f, '0.5.4-dev.48')).not.toBeNull();
    expect(resolve(f, '0.5.4-dev.50')).toBeNull();
    expect(resolve(f, '0.5.4-dev.51')).toBeNull();
  });

  it('skips non-semver before values instead of deprecating everyone', () => {
    for (const before of ['latest', '1.2', '1.2.3+build', '', 5, null, '9.0.0.1']) {
      expect(resolve(feed({ before }))).toBeNull();
    }
  });

  it('returns null when the installed version is not strict semver', () => {
    expect(resolve(feed({ before: '9.0.0' }), 'dev')).toBeNull();
    expect(resolve(feed({ before: '9.0.0' }), '1.2')).toBeNull();
    expect(resolve(feed({ before: '9.0.0' }), '1.2.3+x')).toBeNull();
  });

  it('filters by platform', () => {
    const darwinOnly = feed({ before: '9.0.0', platforms: ['darwin'] });
    expect(resolve(darwinOnly, '0.5.4', 'darwin')).not.toBeNull();
    expect(resolve(darwinOnly, '0.5.4', 'win32')).toBeNull();
    const any = feed({ before: '9.0.0' });
    expect(resolve(any, '0.5.4', 'darwin')).not.toBeNull();
    expect(resolve(any, '0.5.4', 'win32')).not.toBeNull();
    expect(resolve(feed({ before: '9.0.0', platforms: [] }))).toBeNull();
    expect(resolve(feed({ before: '9.0.0', platforms: 'darwin' }))).toBeNull();
  });

  it('picks the highest matching before', () => {
    const f = feed({ before: '0.5.6' }, { before: '0.7.0' }, { before: '0.6.0' });
    expect(resolve(f)?.before).toBe('0.7.0');
    const g = feed({ before: '0.7.0', platforms: ['win32'] }, { before: '0.6.0' });
    expect(resolve(g, '0.5.4', 'darwin')?.before).toBe('0.6.0');
  });

  it('sanitises the message', () => {
    expect(resolve(feed({ before: '9.0.0', message: '  hello  ' }))?.message).toBe('hello');
    expect(resolve(feed({ before: '9.0.0', message: '   ' }))).not.toHaveProperty('message');
    expect(resolve(feed({ before: '9.0.0', message: 5 }))).not.toHaveProperty('message');
    expect(resolve(feed({ before: '9.0.0', message: 'x'.repeat(1000) }))?.message).toHaveLength(600);
  });

  it('validates the download url', () => {
    const url = (downloadUrl: unknown) => resolve(feed({ before: '9.0.0', downloadUrl }))?.downloadUrl;
    expect(url('http://cyboflow.com/download')).toBe(DEFAULT_URL);
    expect(url('https://evil.example/x')).toBe(DEFAULT_URL);
    expect(url('https://evilcyboflow.com/x')).toBe(DEFAULT_URL);
    expect(url('https://cyboflow.com.evil.io/x')).toBe(DEFAULT_URL);
    expect(url('https://user:pw@cyboflow.com/x')).toBe(DEFAULT_URL);
    expect(url('not a url')).toBe(DEFAULT_URL);
    expect(url(42)).toBe(DEFAULT_URL);
    expect(url('https://cyboflow.com/download')).toBe('https://cyboflow.com/download');
    expect(url('https://www.cyboflow.com/x')).toBe('https://www.cyboflow.com/x');
  });

  it('does not let one invalid entry hide a valid sibling', () => {
    const f = feed(null, 'x', { before: 'nope' }, { before: '9.0.0', platforms: [] }, { before: '0.6.0' });
    expect(resolve(f)?.before).toBe('0.6.0');
  });
});
