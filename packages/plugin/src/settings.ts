import {
  App,
  Notice,
  PluginSettingTab,
  Setting,
  type SettingDefinitionItem
} from "obsidian";
import { formatRepoSizeKiB } from "./github-backend.js";
import type EncryptedGitHubBackupPlugin from "./main.js";

export class BackupSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private readonly plugin: EncryptedGitHubBackupPlugin
  ) {
    super(app, plugin);
  }

  override getSettingDefinitions(): SettingDefinitionItem[] {
    const configDir = this.app.vault.configDir;
    const pinnedDesc = (): string =>
      `Pinned to ${this.plugin.backupSettings.pinnedFormatSha256.slice(0, 16)}… to protect against unexpected resets or format substitution. Reset only if you intentionally recreated or switched the backup repository.`;
    const storageDesc = (): string => {
      if (this.plugin.lastRepoSizeKiB === null) {
        return "Run Test connection or Back up encrypted vault to GitHub to view repository size.";
      }
      const pct = Math.min(999, Math.round((this.plugin.lastRepoSizeKiB / (1024 * 1024)) * 100));
      const blobPart =
        this.plugin.lastBlobCount !== null ? `, ${this.plugin.lastBlobCount} blobs` : "";
      return `${formatRepoSizeKiB(this.plugin.lastRepoSizeKiB)} / 1 GB recommended (${pct}%${blobPart}).`;
    };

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
                this.plugin.clearRepoStats();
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
        name: "GitHub repository storage",
        desc: storageDesc(),
        render: (setting: Setting) => {
          setting.setDesc(storageDesc());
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
                  this.update();
                  const details: string[] = [];
                  details.push(
                    health.initialized ? `${health.blobCount ?? 0} blobs` : "not initialized yet"
                  );
                  if (health.repoSizeKiB !== undefined) {
                    details.push(formatRepoSizeKiB(health.repoSizeKiB));
                  }
                  new Notice(
                    health.ok
                      ? `GitHub repository reachable (${details.join(", ")})`
                      : `GitHub repository error: ${health.lastError ?? "unhealthy"}`
                  );
                } catch (err) {
                  new Notice(`Connection failed: ${err instanceof Error ? err.message : String(err)}`);
                }
              })
            )
            .addButton((btn) =>
              btn
                .setButtonText("Back up encrypted vault to GitHub")
                .setCta()
                .onClick(async () => {
                  await this.plugin.runBackup(true);
                  this.update();
                })
            );
        }
      },
      {
        type: "group",
        heading: "Advanced",
        items: [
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
                    this.plugin.clearRepoStats();
                    await this.plugin.saveSettings();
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
            name: "Show status bar indicator",
            desc: "Display live backup status in the bottom-right status bar (desktop only).",
            render: (setting: Setting) => {
              setting.addToggle((toggle) =>
                toggle
                  .setValue(this.plugin.backupSettings.showStatusBar)
                  .onChange(async (value) => {
                    this.plugin.backupSettings.showStatusBar = value;
                    await this.plugin.saveSettings();
                    this.plugin.syncStatusBarVisibility();
                  })
              );
            }
          },
          {
            name: "Pinned vault format fingerprint",
            desc: pinnedDesc(),
            visible: () => Boolean(this.plugin.backupSettings.pinnedFormatSha256),
            render: (setting: Setting) => {
              setting.setDesc(pinnedDesc()).addButton((btn) =>
                btn
                  .setButtonText("Reset pin")
                  .setDestructive()
                  .onClick(async () => {
                    this.plugin.backupSettings.pinnedFormatSha256 = "";
                    this.plugin.clearCachedKeys();
                    await this.plugin.saveSettings();
                    new Notice("Pinned vault format fingerprint cleared.");
                    this.update();
                  })
              );
            }
          }
        ]
      }
    ];
  }
}
