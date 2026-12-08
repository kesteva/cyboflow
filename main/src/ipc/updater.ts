import { IpcMain } from 'electron';
import type { AppServices } from './types';
import * as fs from 'fs';
import * as path from 'path';
import { commandExecutor } from '../utils/commandExecutor';
import { quoteForShellString, resolveGitCommand } from '../utils/gitExeFinder';
import { getCurrentWorktreeName } from '../utils/worktreeUtils';
import { resolveHostSessionName } from '../utils/hostSessionName';
import { getCyboflowDirectory, resolvePackagedVariant } from '../utils/cyboflowDirectory';
import { AppUpdater } from '../services/appUpdater';
import { defaultDownloadUrl, feedStatusUrl } from '../services/feedStatus';

export function registerUpdaterHandlers(ipcMain: IpcMain, services: AppServices): void {
  const { app, getMainWindow, logger } = services;

  // The in-app auto-updater (electron-updater). Constructed + wired once here; a
  // no-op in dev (see AppUpdater.init). The update feed (stable vs dev) is fixed
  // at build time per app variant — there is no in-app channel switch. Lifecycle
  // events reach the renderer over the 'updater:event' channel; check/download/
  // install are user-triggered from the UI (Settings → Updates, About dialog).
  // Packaged builds also read <variant>/feed-status.json (see feedStatus.ts) so a
  // feed that can no longer update this build can say so.
  const variant = app.isPackaged ? resolvePackagedVariant() : null;
  const appUpdater = new AppUpdater(
    app,
    getMainWindow,
    logger,
    process.platform,
    variant
      ? { url: feedStatusUrl(variant), defaultDownloadUrl: defaultDownloadUrl(variant) }
      : null,
  );
  appUpdater.init();

  ipcMain.handle('updater:check', async () => {
    try {
      return { success: true, data: await appUpdater.check() };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : 'Update check failed' };
    }
  });

  ipcMain.handle('updater:download', async () => {
    try {
      await appUpdater.download();
      return { success: true };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : 'Update download failed' };
    }
  });

  ipcMain.handle('updater:install', () => {
    appUpdater.install();
    return { success: true };
  });

  ipcMain.handle('version:get-info', () => {
    try {
      let buildDate: string | undefined;
      let gitCommit: string | undefined;
      let buildTimestamp: number | undefined;
      let worktreeName: string | undefined;
      let sessionName: string | undefined;
      let variant: 'stable' | 'dev' | undefined;

      // Try to read build info if in packaged app
      if (app.isPackaged) {
        try {
          const buildInfoPath = path.join(process.resourcesPath, 'app', 'main', 'dist', 'buildInfo.json');
          if (fs.existsSync(buildInfoPath)) {
            const buildInfo = JSON.parse(fs.readFileSync(buildInfoPath, 'utf8'));
            buildDate = buildInfo.buildDate;
            gitCommit = buildInfo.gitCommit;
            buildTimestamp = buildInfo.buildTimestamp;
            variant = buildInfo.variant === 'dev' ? 'dev' : 'stable';
          }
        } catch (err) {
          console.warn('Could not read build info:', err);
        }
      }

      // For development builds, try to get git commit hash dynamically
      if (!app.isPackaged) {
        try {
          // gitExeFinder: a dev launch may still have git off the inherited PATH.
          const gitCommand = quoteForShellString(resolveGitCommand());
          const gitHash = commandExecutor.execSync(`${gitCommand} rev-parse --short HEAD`, {
            encoding: 'utf8',
            cwd: process.cwd(),
            silent: true
          }).trim();

          // Check if the working directory is clean (no uncommitted changes)
          try {
            commandExecutor.execSync(`${gitCommand} diff-index --quiet HEAD --`, {
              encoding: 'utf8',
              cwd: process.cwd(),
              silent: true
            });
            gitCommit = gitHash;
          } catch {
            // Working directory has uncommitted changes
            gitCommit = `${gitHash} (modified)`;
          }
        } catch (err) {
          console.warn('Could not get git commit:', err);
          gitCommit = 'unknown';
        }

        // Detect current worktree name for development builds only
        worktreeName = getCurrentWorktreeName(process.cwd());

        // A renamed session is far more legible than its auto-generated
        // worktree slug, and the name only exists in the HOSTING instance's
        // database — see resolveHostSessionName. Only reported when it actually
        // differs from the worktree name, so the renderer never has to compare.
        if (worktreeName) {
          const hostSessionName = resolveHostSessionName(process.cwd());
          if (hostSessionName && hostSessionName !== worktreeName) {
            sessionName = hostSessionName;
          }
        }
      }

      const responseData: {
        current: string;
        name: string;
        workingDirectory: string;
        cyboflowDirectory: string;
        buildDate?: string;
        gitCommit?: string;
        buildTimestamp?: number;
        worktreeName?: string;
        sessionName?: string;
        variant?: 'stable' | 'dev';
      } = {
        current: app.getVersion(),
        name: app.getName(),
        workingDirectory: process.cwd(),
        cyboflowDirectory: getCyboflowDirectory(),
        buildDate,
        gitCommit,
        buildTimestamp,
        variant
      };

      // Only include worktreeName in development builds and when defined
      if (!app.isPackaged && worktreeName) {
        responseData.worktreeName = worktreeName;
      }

      // Same dev-only gate as worktreeName: the session name is a dogfooding
      // affordance, absent from packaged builds.
      if (!app.isPackaged && sessionName) {
        responseData.sessionName = sessionName;
      }

      return {
        success: true,
        data: responseData
      };
    } catch (error) {
      console.error('Failed to get version info:', error);
      return { success: false, error: 'Failed to get version info' };
    }
  });

} 