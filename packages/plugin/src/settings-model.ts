export interface PluginSettings {
  serverUrl: string;
  apiToken: string;
  passphrase: string;
  intervalMinutes: number;
  includeObsidianConfig: boolean;
  allowInsecureHttp: boolean;
  pinnedFormatSha256: string;
  ignorePatterns: string;
}

export const DEFAULT_SETTINGS: PluginSettings = {
  serverUrl: "",
  apiToken: "",
  passphrase: "",
  intervalMinutes: 60,
  includeObsidianConfig: false,
  allowInsecureHttp: false,
  pinnedFormatSha256: "",
  ignorePatterns: [".trash/**", ".git/**", ".DS_Store", "Thumbs.db"].join("\n")
};
