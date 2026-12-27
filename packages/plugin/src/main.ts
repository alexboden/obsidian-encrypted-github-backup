import { Notice, Platform, Plugin } from "obsidian";
import { defaultIgnorePatterns, zeroizeKeys, type VaultKeys } from "@oegb/core";
import { executeBackup, fetchHealth, type HealthResponse, type RateLimitInfo } from "./backup.js";
import { parseGithubRepo } from "./github-backend.js";
import { BackupSettingTab } from "./settings.js";
import { DEFAULT_SETTINGS, type PluginSettings } from "./settings-model.js";

export default class EncryptedGitHubBackupPlugin extends Plugin {
  backupSettings: PluginSettings = { ...DEFAULT_SETTINGS };
  private cachedKeys: VaultKeys | null = null;
  private backingUp = false;
  private lastScheduledAt = Date.now();
  private statusBarEl: HTMLElement | null = null;
  private lastStatusText = "Backup: idle";
  lastRateLimit: RateLimitInfo | null = null;
  lastRepoSizeKiB: number | null = null;
  lastBlobCount: number | null = null;

  override async onload(): Promise<void> {
    await this.loadSettings();

    this.syncStatusBarVisibility();

    this.addRibbonIcon("upload-cloud", "Back up encrypted vault to GitHub", () => {
      void this.runBackup(true);
    });

    this.addCommand({
      id: "backup-vault-now",
      name: "Back up vault now",
      callback: () => {
        void this.runBackup(true);
      }
    });

    this.addCommand({
      id: "open-backup-repo",
      name: "Open encrypted repository on GitHub",
      callback: () => {
        if (!this.backupSettings.githubRepo) {
          new Notice("Configure GitHub repository in Encrypted GitHub Backup settings.");
          return;
        }
        try {
          const { owner, repo } = parseGithubRepo(this.backupSettings.githubRepo);
          const url = `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
          window.open(url, "_blank", "noopener,noreferrer");
        } catch (err) {
          new Notice(err instanceof Error ? err.message : String(err));
        }
      }
    });

    this.addSettingTab(new BackupSettingTab(this.app, this));
    this.resetSchedule();

    this.registerInterval(
      window.setInterval(() => {
        const mins = Math.min(Math.max(0, Math.floor(this.backupSettings.intervalMinutes)), 10080);
        if (mins > 0 && !this.backingUp && Date.now() - this.lastScheduledAt >= mins * 60 * 1000) {
          this.lastScheduledAt = Date.now();
          void this.runBackup(false);
        }
      }, 60 * 1000)
    );
  }

  override onunload(): void {
    this.clearCachedKeys();
  }

  async loadSettings(): Promise<void> {
    const saved = (await this.loadData()) as Partial<PluginSettings> | null;
    this.backupSettings = {
      ...DEFAULT_SETTINGS,
      ignorePatterns: defaultIgnorePatterns(this.app.vault.configDir).join("\n"),
      ...(saved ?? {})
    };
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.backupSettings);
  }

  clearCachedKeys(): void {
    if (this.cachedKeys) {
      zeroizeKeys(this.cachedKeys);
      this.cachedKeys = null;
    }
  }

  clearRepoStats(): void {
    this.lastRepoSizeKiB = null;
    this.lastBlobCount = null;
  }

  resetSchedule(): void {
    this.lastScheduledAt = Date.now();
  }

  syncStatusBarVisibility(): void {
    if (this.backupSettings.showStatusBar && !Platform.isMobile) {
      if (!this.statusBarEl) {
        this.statusBarEl = this.addStatusBarItem();
      }
      this.statusBarEl.setText(this.lastStatusText);
    } else if (this.statusBarEl) {
      this.statusBarEl.remove();
      this.statusBarEl = null;
    }
  }

  private setStatus(text: string): void {
    this.lastStatusText = text;
    if (this.statusBarEl) {
      this.statusBarEl.setText(text);
    }
  }

  async checkServerHealth(): Promise<HealthResponse> {
    const health = await fetchHealth(this.backupSettings);
    if (health.rateLimit) {
      this.lastRateLimit = health.rateLimit;
    }
    if (health.repoSizeKiB !== undefined) {
      this.lastRepoSizeKiB = health.repoSizeKiB;
    }
    if (health.blobCount !== undefined) {
      this.lastBlobCount = health.blobCount;
    }
    return health;
  }

  async runBackup(interactive: boolean): Promise<void> {
    if (this.backingUp) {
      if (interactive) new Notice("Backup already in progress.");
      return;
    }

    if (
      !this.backupSettings.githubRepo ||
      !this.backupSettings.githubToken ||
      !this.backupSettings.passphrase
    ) {
      if (interactive) {
        new Notice(
          "Configure GitHub repository, personal access token, and passphrase in Encrypted GitHub Backup settings."
        );
      }
      return;
    }

    this.backingUp = true;
    if (interactive && !this.statusBarEl) {
      new Notice("Starting encrypted backup to GitHub…");
    }
    const settingsSnapshot = { ...this.backupSettings };
    const sameTarget = (): boolean =>
      this.backupSettings.githubRepo === settingsSnapshot.githubRepo &&
      this.backupSettings.githubBranch === settingsSnapshot.githubBranch;

    try {
      const result = await executeBackup({
        vault: this.app.vault,
        pluginId: this.manifest.id,
        pluginDir: this.manifest.dir,
        settings: settingsSnapshot,
        cachedKeys: this.cachedKeys,
        onKeysResolved: (keys) => {
          if (this.backupSettings.passphrase === settingsSnapshot.passphrase && sameTarget()) {
            this.clearCachedKeys();
            this.cachedKeys = keys;
          } else {
            zeroizeKeys(keys);
          }
        },
        onFormatPinned: async (sha256) => {
          if (sameTarget()) {
            this.backupSettings.pinnedFormatSha256 = sha256;
            await this.saveSettings();
          }
        },
        onProgress: (msg) => this.setStatus(`Backup: ${msg}`)
      });

      if (result.rateLimit) {
        this.lastRateLimit = result.rateLimit;
      }
      if (result.repoSizeKiB !== undefined) {
        this.lastRepoSizeKiB = result.repoSizeKiB;
      }
      if (result.blobCount !== undefined) {
        this.lastBlobCount = result.blobCount;
      }
      this.resetSchedule();

      const now = new Date().toTimeString().slice(0, 5);
      if (result.status === "up_to_date") {
        this.setStatus(`Backup: up to date (${now})`);
        if (interactive) {
          new Notice(`Vault already up to date (${result.totalFiles} files).`);
        }
      } else {
        this.setStatus(`Backup: ok (${now})`);
        if (interactive) {
          new Notice(
            `Vault backed up (+${result.addedBlobs ?? 0} / -${result.removedBlobs ?? 0} blobs, ${result.totalFiles} files).`
          );
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setStatus("Backup: failed");
      new Notice(`Encrypted backup failed: ${msg}`, 8000);
    } finally {
      this.backingUp = false;
    }
  }
}
