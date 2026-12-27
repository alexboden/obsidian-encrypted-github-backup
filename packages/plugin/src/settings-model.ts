export interface PluginSettings {
  githubRepo: string;
  githubBranch: string;
  githubToken: string;
  passphrase: string;
  intervalMinutes: number;
  includeObsidianConfig: boolean;
  showStatusBar: boolean;
  pinnedFormatSha256: string;
  ignorePatterns: string;
}

export const DEFAULT_SETTINGS: PluginSettings = {
  githubRepo: "",
  githubBranch: "main",
  githubToken: "",
  passphrase: "",
  intervalMinutes: 60,
  includeObsidianConfig: false,
  showStatusBar: false,
  pinnedFormatSha256: "",
  ignorePatterns: [".trash/**", ".git/**", ".DS_Store", "Thumbs.db"].join("\n")
};
