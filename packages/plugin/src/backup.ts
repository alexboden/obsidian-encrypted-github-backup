import { requestUrl } from "obsidian";
import type { Vault } from "obsidian";
import { createIgnoreMatcher, defaultIgnorePatterns, type VaultKeys } from "@oegb/core";
import {
  executeGithubBackup,
  fetchGithubHealth,
  type GithubBackupResult,
  type GithubHealthResult,
  type GithubRateLimitInfo,
  type HttpRequester,
  type ScannedVaultFile
} from "./github-backend.js";
import type { PluginSettings } from "./settings-model.js";

export type ScannedFile = ScannedVaultFile;
export type BackupResult = GithubBackupResult;
export type RateLimitInfo = GithubRateLimitInfo;

export interface HealthResponse extends GithubHealthResult {
  lastError?: string | null;
}

const obsidianRequester: HttpRequester = async (params) => {
  const res = await requestUrl({
    url: params.url,
    method: params.method,
    headers: params.headers,
    body: params.body,
    throw: false
  });
  let parsedJson: unknown = null;
  try {
    parsedJson = res.json;
  } catch {
    parsedJson = null;
  }
  return {
    status: res.status,
    headers: res.headers ?? {},
    text: res.text ?? "",
    json: parsedJson
  };
};

function normalizeAdapterPath(rawPath: string): string {
  return rawPath.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/^\/+/, "");
}

function isSelfPluginPath(
  vaultPath: string,
  configDir: string,
  pluginId: string,
  pluginDir?: string
): boolean {
  const normPath = normalizeAdapterPath(vaultPath).toLowerCase();
  const normConfig = normalizeAdapterPath(configDir).replace(/\/+$/, "").toLowerCase();
  const prefixes = [`${normConfig}/plugins/${pluginId.toLowerCase()}`];
  if (pluginDir) {
    const normPluginDir = normalizeAdapterPath(pluginDir).replace(/\/+$/, "").toLowerCase();
    if (normPluginDir) prefixes.push(normPluginDir);
  }
  for (const prefix of prefixes) {
    if (normPath === prefix || normPath.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  return false;
}

const MAX_CONFIG_SCAN_DEPTH = 32;

async function listAdapterFilesRecursive(
  vault: Vault,
  dir: string,
  out: string[],
  shouldSkipDir: (dirPath: string) => boolean,
  visited = new Set<string>(),
  depth = 0
): Promise<void> {
  if (depth > MAX_CONFIG_SCAN_DEPTH) return;
  const normDir = normalizeAdapterPath(dir).replace(/\/+$/, "");
  if (visited.has(normDir) || shouldSkipDir(normDir)) return;
  visited.add(normDir);

  let listing: { files: string[]; folders: string[] };
  try {
    listing = await vault.adapter.list(dir);
  } catch {
    return;
  }
  for (const filePath of listing.files) {
    out.push(filePath);
  }
  for (const folderPath of listing.folders) {
    await listAdapterFilesRecursive(vault, folderPath, out, shouldSkipDir, visited, depth + 1);
  }
}

export async function scanVaultFiles(
  vault: Vault,
  pluginId: string,
  settings: PluginSettings,
  pluginDir?: string
): Promise<ScannedFile[]> {
  const userPatterns = settings.ignorePatterns.split(/\r?\n/);
  const configDefaults = defaultIgnorePatterns(vault.configDir);
  const matcher = createIgnoreMatcher([...configDefaults, ...userPatterns]);

  const results: ScannedFile[] = [];
  const seen = new Set<string>();

  for (const file of vault.getFiles()) {
    if (isSelfPluginPath(file.path, vault.configDir, pluginId, pluginDir)) continue;
    if (matcher.isIgnored(file.path)) continue;
    seen.add(file.path);
    results.push({
      path: file.path,
      mtime: file.stat.mtime,
      async readBytes() {
        const ab = await vault.readBinary(file);
        return new Uint8Array(ab);
      }
    });
  }

  if (settings.includeObsidianConfig) {
    const configFiles: string[] = [];
    await listAdapterFilesRecursive(
      vault,
      vault.configDir,
      configFiles,
      (dirPath) =>
        isSelfPluginPath(dirPath, vault.configDir, pluginId, pluginDir) ||
        matcher.isIgnored(`${dirPath}/`)
    );
    for (const rawRelPath of configFiles) {
      const relPath = normalizeAdapterPath(rawRelPath);
      if (!relPath || seen.has(relPath)) continue;
      if (isSelfPluginPath(relPath, vault.configDir, pluginId, pluginDir)) continue;
      if (matcher.isIgnored(relPath)) continue;
      const stat = await vault.adapter.stat(rawRelPath).catch(() => null);
      if (!stat || stat.type !== "file") continue;
      seen.add(relPath);
      results.push({
        path: relPath,
        mtime: stat.mtime,
        async readBytes() {
          const ab = await vault.adapter.readBinary(rawRelPath);
          return new Uint8Array(ab);
        }
      });
    }
  }

  results.sort((a, b) => a.path.localeCompare(b.path));
  return results;
}

export async function fetchHealth(settings: PluginSettings): Promise<HealthResponse> {
  return fetchGithubHealth(settings, obsidianRequester);
}

export async function executeBackup(params: {
  vault: Vault;
  pluginId: string;
  pluginDir?: string;
  settings: PluginSettings;
  cachedKeys: VaultKeys | null;
  onKeysResolved: (keys: VaultKeys) => void;
  onFormatPinned: (sha256: string) => Promise<void>;
  onProgress?: (message: string) => void;
}): Promise<BackupResult> {
  const { vault, pluginId, pluginDir, onKeysResolved, onFormatPinned, onProgress } = params;
  const settings: PluginSettings = { ...params.settings };
  onProgress?.("Scanning vault…");
  const scanned = await scanVaultFiles(vault, pluginId, settings, pluginDir);
  return executeGithubBackup({
    settings,
    vaultName: vault.getName(),
    scanned,
    cachedKeys: params.cachedKeys,
    onKeysResolved,
    onFormatPinned,
    onProgress,
    request: obsidianRequester
  });
}
