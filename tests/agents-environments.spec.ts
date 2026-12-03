/**
 * Agents & Environments smoke (blocking minimal tier): the pane opens behind the dev-build flag and
 * switches tabs.
 *
 * Threads stay inert with no account: no thread rows, no New thread button and no history control, in the pane or in
 * Settings -> Integrations.
 *
 * No network: a fresh data dir has no cloud account row and no connections, so neither the cloud
 * client nor the inbound pump issues a request, and the spec never opens the Connect dialog. The e2e
 * app runs unpackaged, so it is a dev build and only the config flag is needed; ConfigManager merges
 * this partial config.json over its defaults.
 */
import fs from 'node:fs';
import path from 'node:path';
import { test as base, expect, dismissDialogs, makeTmpDataDir, rmTmpDataDir } from './helpers/electronApp';

const test = base.extend<{ dataDir: string }>({
  // eslint-disable-next-line no-empty-pattern -- Playwright fixture signature
  dataDir: async ({}, use) => {
    const dir = makeTmpDataDir();
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ agents: { enabled: true } }));
    await use(dir);
    rmTmpDataDir(dir);
  },
});

test('Agents & Environments pane opens behind the flag and switches tabs', async ({ page }) => {
  await dismissDialogs(page);
  const item = page.locator('[data-testid="agents-env-rail-item"]');
  await expect(item).toBeVisible({ timeout: 15_000 });
  await expect(item).toHaveAttribute('aria-pressed', 'false');
  await item.click();
  await expect(page.locator('[data-testid="agents-env-view"]')).toBeVisible();
  await expect(item).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-testid="agents-env-tab-agents"]')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('[data-testid="agents-empty"]')).toBeVisible();
  // Threads stay inert with no account: no thread rows, no New thread (it needs an agent), no thread menu, and
  // no history control anywhere in the pane.
  await expect(page.locator('[data-testid="rail-persistent-agents"]')).toHaveCount(0);
  await expect(page.locator('[data-testid^="rail-thread-row-"]')).toHaveCount(0);
  await expect(page.locator('[data-testid="agents-new-thread-button"]')).toHaveCount(0);
  await expect(page.locator('[data-testid="thread-menu"]')).toHaveCount(0);
  await expect(page.locator('[data-testid="history-sync-section"]')).toHaveCount(0);
  await page.locator('[data-testid="agents-env-tab-environments"]').click();
  // `environments.enabled` is unset in the fresh config, so the tab shows its off state (no host
  // preflight, no network).
  await expect(page.locator('[data-testid="environments-off"]')).toBeVisible();
  await item.click();
  await expect(page.locator('[data-testid="agents-env-view"]')).toHaveCount(0);

  // Settings -> Integrations: the cloud card shows signed out, so the history section (it needs an account) is absent.
  await dismissDialogs(page);
  await page.locator('[data-testid="settings-button"]').click();
  const dialog = page.locator('div[role="dialog"]:has-text("Settings")');
  await expect(dialog).toBeVisible({ timeout: 10_000 });
  await dialog.getByRole('button', { name: 'Integrations', exact: true }).click();
  await expect(page.locator('[data-testid="cloud-account-section"]')).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('[data-testid="history-sync-section"]')).toHaveCount(0);
});
