import {
  App,
  Notice,
  PluginSettingTab,
  Setting,
  type SettingDefinitionItem
} from "obsidian";
import type EncryptedGitHubBackupPlugin from "./main.js";

export class BackupSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private readonly plugin: EncryptedGitHubBackupPlugin
  ) {
    super(app, plugin);
  }

  private buildDefinitions(onPinReset: () => void): SettingDefinitionItem[] {
    const configDir = this.app.vault.configDir;
    const pinnedDesc = (): string =>
      `Pinned to ${this.plugin.backupSettings.pinnedFormatSha256.slice(0, 16)}… to protect against unexpected resets or format substitution. Reset only if you intentionally recreated or switched the backup repository.`;

    return [
      {
        name: "GitHub repository",
        desc: "Target repository in owner/repo format (private or public). All contents and filenames are encrypted locally before upload.",
        render: (setting: Setting) => {
          setting.addText((text) =>
            text
              .setPlaceholder("your-username/vault-backup")
              .setValue(this.plugin.backupSettings.githubRepo)
              .onChange(async (value) => {
                this.plugin.backupSettings.githubRepo = value.trim();
                this.plugin.clearCachedKeys();
                await this.plugin.saveSettings();
              })
          );
        }
      },
      {
        name: "GitHub branch",
        desc: "Branch to commit encrypted snapshots to (default: main).",
        render: (setting: Setting) => {
          setting.addText((text) =>
            text
              .setPlaceholder("main")
              .setValue(this.plugin.backupSettings.githubBranch)
              .onChange(async (value) => {
                this.plugin.backupSettings.githubBranch = value.trim() || "main";
                this.plugin.clearCachedKeys();
                await this.plugin.saveSettings();
              })
          );
        }
      },
      {
        name: "GitHub personal access token",
        desc: `Fine-grained PAT scoped to only this repository with Contents (Read and write) permission. Stored in this plugin's data.json — avoid syncing ${configDir}/plugins/ to untrusted services.`,
        render: (setting: Setting) => {
          setting.addText((text) => {
            text.inputEl.type = "password";
            text.inputEl.autocomplete = "off";
            text
              .setPlaceholder("github_pat_...")
              .setValue(this.plugin.backupSettings.githubToken)
              .onChange(async (value) => {
                this.plugin.backupSettings.githubToken = value.trim();
                await this.plugin.saveSettings();
              });
          });
        }
      },
      {
        name: "Vault passphrase",
        desc: `Used locally to encrypt all notes and filenames before upload. Stored in this plugin's data.json (always excluded from backups, but do not sync ${configDir}/plugins/ to untrusted cloud storage). Keep a copy in a password manager.`,
        render: (setting: Setting) => {
          setting.addText((text) => {
            text.inputEl.type = "password";
            text.inputEl.autocomplete = "off";
            text
              .setPlaceholder("Strong passphrase")
              .setValue(this.plugin.backupSettings.passphrase)
              .onChange(async (value) => {
                this.plugin.backupSettings.passphrase = value;
                this.plugin.clearCachedKeys();
                await this.plugin.saveSettings();
              });
          });
        }
      },
      {
        name: "Auto-backup interval (minutes)",
        desc: "Set to 0 to disable scheduled backups and run manually only (max 10080 = 7 days).",
        render: (setting: Setting) => {
          setting.addText((text) =>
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
        }
      },
      {
        name: `Include ${configDir} config folder`,
        desc: "Back up Obsidian settings and plugins. Warning: other plugins' data.json files (e.g. sync credentials) will be included inside your encrypted backup. This plugin's own folder is always excluded.",
        render: (setting: Setting) => {
          setting.addToggle((toggle) =>
            toggle
              .setValue(this.plugin.backupSettings.includeObsidianConfig)
              .onChange(async (value) => {
                this.plugin.backupSettings.includeObsidianConfig = value;
                await this.plugin.saveSettings();
              })
          );
        }
      },
      {
        name: "Ignore patterns",
        desc: "One glob pattern per line (e.g. *.tmp, Private/).",
        render: (setting: Setting) => {
          setting.addTextArea((area) => {
            area.inputEl.rows = 6;
            area.inputEl.addClass("oegb-ignore-patterns");
            area
              .setValue(this.plugin.backupSettings.ignorePatterns)
              .onChange(async (value) => {
                this.plugin.backupSettings.ignorePatterns = value;
                await this.plugin.saveSettings();
              });
          });
        }
      },
      {
        name: "Pinned vault format fingerprint",
        desc: pinnedDesc(),
        visible: () => Boolean(this.plugin.backupSettings.pinnedFormatSha256),
        render: (setting: Setting) => {
          setting.setDesc(pinnedDesc()).addButton((btn) => {
            btn.setButtonText("Reset pin");
            if (typeof btn.setDestructive === "function") {
              btn.setDestructive();
            }
            btn.onClick(async () => {
              this.plugin.backupSettings.pinnedFormatSha256 = "";
              this.plugin.clearCachedKeys();
              await this.plugin.saveSettings();
              new Notice("Pinned vault format fingerprint cleared.");
              onPinReset();
            });
          });
        }
      },
      {
        name: "Actions",
        desc: "Verify repository access or trigger an immediate encrypted backup.",
        render: (setting: Setting) => {
          setting
            .addButton((btn) =>
              btn.setButtonText("Test connection").onClick(async () => {
                try {
                  const health = await this.plugin.checkServerHealth();
                  new Notice(
                    health.ok
                      ? `GitHub repository reachable (${health.initialized ? `${health.blobCount ?? 0} blobs` : "not initialized yet"})`
                      : `GitHub repository error: ${health.lastError ?? "unhealthy"}`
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
    ];
  }

  override getSettingDefinitions(): SettingDefinitionItem[] {
    return this.buildDefinitions(() => {
      this.update();
    });
  }

  private renderLegacySettings(): void {
    const { containerEl } = this;
    containerEl.empty();

    const defs = this.buildDefinitions(() => {
      this.renderLegacySettings();
    });

    for (const item of defs) {
      if (!("render" in item) || typeof item.render !== "function") continue;
      const isVisible = typeof item.visible === "function" ? item.visible() : item.visible ?? true;
      if (!isVisible) continue;
      const setting = new Setting(containerEl).setName(item.name);
      if (item.desc) {
        setting.setDesc(item.desc);
      }
      item.render(setting, undefined as never);
    }
  }

  override display(): void {
    this.renderLegacySettings();
  }
}
