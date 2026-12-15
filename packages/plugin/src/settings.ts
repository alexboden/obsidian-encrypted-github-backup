import { App, PluginSettingTab, Setting, Notice } from "obsidian";
import type EncryptedGitHubBackupPlugin from "./main.js";
import type { BackendMode } from "./settings-model.js";

export class BackupSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private readonly plugin: EncryptedGitHubBackupPlugin
  ) {
    super(app, plugin);
  }

  override display(): void {
    const { containerEl } = this;
    const configDir = this.app.vault.configDir;
    containerEl.empty();

    new Setting(containerEl)
      .setName("Backup destination")
      .setDesc(
        "Push encrypted snapshots directly to GitHub (no server needed) or through a self-hosted Docker backup server."
      )
      .addDropdown((dropdown) =>
        dropdown
          .addOption("github", "Direct to GitHub (no server)")
          .addOption("server", "Self-hosted backup server")
          .setValue(this.plugin.backupSettings.backendMode)
          .onChange(async (value) => {
            this.plugin.backupSettings.backendMode = value === "server" ? ("server" as BackendMode) : "github";
            this.plugin.clearCachedKeys();
            await this.plugin.saveSettings();
            this.display();
          })
      );

    if (this.plugin.backupSettings.backendMode === "github") {
      new Setting(containerEl)
        .setName("GitHub repository")
        .setDesc("Target repository in owner/repo format (private or public). All contents are encrypted locally before upload.")
        .addText((text) =>
          text
            .setPlaceholder("your-username/vault-backup")
            .setValue(this.plugin.backupSettings.githubRepo)
            .onChange(async (value) => {
              this.plugin.backupSettings.githubRepo = value.trim();
              this.plugin.clearCachedKeys();
              await this.plugin.saveSettings();
            })
        );

      new Setting(containerEl)
        .setName("GitHub branch")
        .setDesc("Branch to commit encrypted snapshots to (default: main).")
        .addText((text) =>
          text
            .setPlaceholder("main")
            .setValue(this.plugin.backupSettings.githubBranch)
            .onChange(async (value) => {
              this.plugin.backupSettings.githubBranch = value.trim() || "main";
              this.plugin.clearCachedKeys();
              await this.plugin.saveSettings();
            })
        );

      new Setting(containerEl)
        .setName("GitHub personal access token")
        .setDesc(
          `Fine-grained PAT scoped to only this repository with Contents (Read and write) permission. Stored in this plugin's data.json — avoid syncing ${configDir}/plugins/ to untrusted services.`
        )
        .addText((text) => {
          text.inputEl.type = "password";
          text
            .setPlaceholder("github_pat_...")
            .setValue(this.plugin.backupSettings.githubToken)
            .onChange(async (value) => {
              this.plugin.backupSettings.githubToken = value.trim();
              await this.plugin.saveSettings();
            });
        });
    } else {
      new Setting(containerEl)
        .setName("Backup server URL")
        .setDesc(
          "HTTPS URL of your self-hosted Docker backup server (e.g. https://vault-backup.example.com). Loopback http://127.0.0.1 is also allowed."
        )
        .addText((text) =>
          text
            .setPlaceholder("https://vault-backup.example.com")
            .setValue(this.plugin.backupSettings.serverUrl)
            .onChange(async (value) => {
              this.plugin.backupSettings.serverUrl = value.trim().replace(/\/+$/, "");
              this.plugin.clearCachedKeys();
              await this.plugin.saveSettings();
            })
        );

      new Setting(containerEl)
        .setName("Allow insecure HTTP (non-loopback)")
        .setDesc(
          "Not recommended. Enable only if connecting over an already-encrypted private tunnel without TLS."
        )
        .addToggle((toggle) =>
          toggle
            .setValue(this.plugin.backupSettings.allowInsecureHttp)
            .onChange(async (value) => {
              this.plugin.backupSettings.allowInsecureHttp = value;
              await this.plugin.saveSettings();
            })
        );

      new Setting(containerEl)
        .setName("API token")
        .setDesc(
          `Bearer token matching API_TOKEN on the backup server. Stored in this plugin's data.json — avoid syncing ${configDir}/plugins/ to untrusted services.`
        )
        .addText((text) => {
          text.inputEl.type = "password";
          text
            .setPlaceholder("Bearer token")
            .setValue(this.plugin.backupSettings.apiToken)
            .onChange(async (value) => {
              this.plugin.backupSettings.apiToken = value.trim();
              await this.plugin.saveSettings();
            });
        });
    }

    new Setting(containerEl)
      .setName("Vault passphrase")
      .setDesc(
        `Used locally to encrypt all notes and filenames before upload. Stored in this plugin's data.json (always excluded from backups, but do not sync ${configDir}/plugins/ to untrusted cloud storage). Keep a copy in a password manager.`
      )
      .addText((text) => {
        text.inputEl.type = "password";
        text
          .setPlaceholder("Strong passphrase")
          .setValue(this.plugin.backupSettings.passphrase)
          .onChange(async (value) => {
            this.plugin.backupSettings.passphrase = value;
            this.plugin.clearCachedKeys();
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("Auto-backup interval (minutes)")
      .setDesc("Set to 0 to disable scheduled backups and run manually only (max 10080 = 7 days).")
      .addText((text) =>
        text
          .setPlaceholder("60")
          .setValue(String(this.plugin.backupSettings.intervalMinutes))
          .onChange(async (value) => {
            const parsed = Number.parseInt(value, 10);
            this.plugin.backupSettings.intervalMinutes =
              Number.isFinite(parsed) && parsed >= 0 ? Math.min(parsed, 10080) : 0;
            await this.plugin.saveSettings();
            this.plugin.resetSchedule();
          })
      );

    new Setting(containerEl)
      .setName(`Include ${configDir} config folder`)
      .setDesc(
        "Back up Obsidian settings and plugins. Warning: other plugins' data.json files (e.g. LiveSync credentials) will be included inside your encrypted backup. This plugin's own folder is always excluded."
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.backupSettings.includeObsidianConfig)
          .onChange(async (value) => {
            this.plugin.backupSettings.includeObsidianConfig = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Ignore patterns")
      .setDesc("One glob pattern per line (e.g. *.tmp, Private/).")
      .addTextArea((area) => {
        area.inputEl.rows = 6;
        area.inputEl.addClass("oegb-ignore-patterns");
        area
          .setValue(this.plugin.backupSettings.ignorePatterns)
          .onChange(async (value) => {
            this.plugin.backupSettings.ignorePatterns = value;
            await this.plugin.saveSettings();
          });
      });

    if (this.plugin.backupSettings.pinnedFormatSha256) {
      new Setting(containerEl)
        .setName("Pinned vault format fingerprint")
        .setDesc(
          `Pinned to ${this.plugin.backupSettings.pinnedFormatSha256.slice(0, 16)}… to protect against unexpected resets or format substitution. Reset only if you intentionally recreated or switched the backup repository.`
        )
        .addButton((btn) =>
          btn
            .setButtonText("Reset pin")
            .setWarning()
            .onClick(async () => {
              this.plugin.backupSettings.pinnedFormatSha256 = "";
              this.plugin.clearCachedKeys();
              await this.plugin.saveSettings();
              new Notice("Pinned vault format fingerprint cleared.");
              this.display();
            })
        );
    }

    new Setting(containerEl)
      .setName("Actions")
      .setDesc("Verify connectivity or trigger an immediate encrypted backup.")
      .addButton((btn) =>
        btn.setButtonText("Test connection").onClick(async () => {
          try {
            const health = await this.plugin.checkServerHealth();
            const label =
              this.plugin.backupSettings.backendMode === "github" ? "GitHub repository" : "Server";
            new Notice(
              health.ok
                ? `${label} reachable (${health.initialized ? `${health.blobCount ?? 0} blobs` : "not initialized yet"})`
                : `${label} reported error: ${health.lastError ?? "unhealthy"}`
            );
          } catch (err) {
            new Notice(`Connection failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        })
      )
      .addButton((btn) =>
        btn
          .setButtonText("Back up now")
          .setCta()
          .onClick(() => {
            void this.plugin.runBackup(true);
          })
      );
  }
}
