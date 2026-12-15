import { Notice, Plugin } from "obsidian";
import { defaultIgnorePatterns, zeroizeKeys, type VaultKeys } from "@oegb/core";
import { executeBackup, fetchHealth, type HealthResponse } from "./backup.js";
import { BackupSettingTab } from "./settings.js";
import { DEFAULT_SETTINGS, type PluginSettings } from "./settings-model.js";

export default class EncryptedGitHubBackupPlugin extends Plugin {
  backupSettings: PluginSettings = { ...DEFAULT_SETTINGS };
  private cachedKeys: VaultKeys | null = null;
  private backingUp = false;
  private lastScheduledAt = Date.now();
  private statusBarEl: HTMLElement | null = null;

  override async onload(): Promise<void> {
    await this.loadSettings();

    this.statusBarEl = this.addStatusBarItem();
    this.setStatus("Backup: idle");

    this.addRibbonIcon("upload-cloud", "Back up vault (encrypted)", () => {
      void this.runBackup(true);
    });

    this.addCommand({
      id: "backup-vault-now",
      name: "Back up vault now",
      callback: () => {
        void this.runBackup(true);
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
    const inferredMode =
      saved && saved.backendMode === undefined && saved.serverUrl ? "server" : DEFAULT_SETTINGS.backendMode;
    this.backupSettings = {
      ...DEFAULT_SETTINGS,
      backendMode: inferredMode,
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

  resetSchedule(): void {
    this.lastScheduledAt = Date.now();
  }

  private setStatus(text: string): void {
    if (this.statusBarEl) {
      this.statusBarEl.setText(text);
    }
  }

  async checkServerHealth(): Promise<HealthResponse> {
    return fetchHealth(this.backupSettings);
  }

  async runBackup(interactive: boolean): Promise<void> {
    if (this.backingUp) {
      if (interactive) new Notice("Backup already in progress.");
      return;
    }

    const isGithubMode = this.backupSettings.backendMode === "github";
    const missingRequired = isGithubMode
      ? !this.backupSettings.githubRepo ||
        !this.backupSettings.githubToken ||
        !this.backupSettings.passphrase
      : !this.backupSettings.serverUrl ||
        !this.backupSettings.apiToken ||
        !this.backupSettings.passphrase;

    if (missingRequired) {
      if (interactive) {
        new Notice(
          isGithubMode
            ? "Configure GitHub repository, personal access token, and passphrase in Encrypted GitHub Backup settings."
            : "Configure server URL, API token, and passphrase in Encrypted GitHub Backup settings."
        );
      }
      return;
    }

    this.backingUp = true;
    const settingsSnapshot = { ...this.backupSettings };
    const sameTarget = (): boolean =>
      this.backupSettings.backendMode === settingsSnapshot.backendMode &&
      (settingsSnapshot.backendMode === "github"
        ? this.backupSettings.githubRepo === settingsSnapshot.githubRepo &&
          this.backupSettings.githubBranch === settingsSnapshot.githubBranch
        : this.backupSettings.serverUrl === settingsSnapshot.serverUrl);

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

      const now = new Date().toTimeString().slice(0, 5);
      if (result.status === "up_to_date") {
        this.setStatus(`Backup: up to date (${now})`);
        if (interactive) new Notice(`Vault already up to date (${result.totalFiles} files).`);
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
