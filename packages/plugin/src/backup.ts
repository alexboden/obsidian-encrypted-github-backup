import { requestUrl } from "obsidian";
import type { Vault } from "obsidian";
import {
  bytesToBase64,
  computeSnapshotTag,
  createIgnoreMatcher,
  createNewVault,
  defaultIgnorePatterns,
  encryptFileBlobs,
  encryptManifest,
  parseVaultFormat,
  planFileEntry,
  sha256Hex,
  unlockVault,
  type ManifestFileEntry,
  type VaultFormat,
  type VaultKeys,
  type VaultManifest
} from "@oegb/core";
import {
  executeGithubBackup,
  fetchGithubHealth,
  type HttpRequester
} from "./github-backend.js";
import type { PluginSettings } from "./settings-model.js";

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

const encoder = new TextEncoder();

export interface ScannedFile {
  path: string;
  mtime: number;
  readBytes(): Promise<Uint8Array>;
}

export interface BackupResult {
  status: "up_to_date" | "committed";
  commitSha?: string | null;
  addedBlobs?: number;
  removedBlobs?: number;
  totalFiles: number;
}

export interface HealthResponse {
  ok: boolean;
  initialized: boolean;
  lastBackupAt?: string | null;
  lastCommitSha?: string | null;
  lastError?: string | null;
  blobCount?: number;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buf = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buf).set(bytes);
  return buf;
}

function assertSafeServerUrl(serverUrl: string, allowInsecureHttp: boolean): void {
  let parsed: URL;
  try {
    parsed = new URL(serverUrl);
  } catch {
    throw new Error("Backup server URL is invalid");
  }
  if (parsed.search || parsed.hash || parsed.username || parsed.password) {
    throw new Error("Backup server URL must not include query strings, fragments, or credentials");
  }
  if (parsed.protocol === "https:") return;
  if (parsed.protocol === "http:") {
    const host = parsed.hostname.toLowerCase();
    const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
    if (isLoopback || allowInsecureHttp) return;
    throw new Error(
      "Refusing to send API token over plaintext HTTP to a non-loopback host. Use https:// or enable 'Allow insecure HTTP' in settings."
    );
  }
  throw new Error(`Unsupported server URL scheme: ${parsed.protocol}`);
}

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

async function computeFormatFingerprint(format: VaultFormat): Promise<string> {
  return sha256Hex(encoder.encode(JSON.stringify(parseVaultFormat(format))));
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
  if (settings.backendMode === "github") {
    return fetchGithubHealth(settings, obsidianRequester);
  }
  if (!settings.serverUrl) {
    throw new Error("Backup server URL is not configured");
  }
  assertSafeServerUrl(settings.serverUrl, settings.allowInsecureHttp);

  if (settings.apiToken) {
    const res = await requestUrl({
      url: `${settings.serverUrl}/api/v1/status`,
      method: "GET",
      headers: { Authorization: `Bearer ${settings.apiToken}` },
      throw: false
    });
    if (res.status === 200 || res.status === 503) {
      return res.json as HealthResponse;
    }
    if (res.status === 401) {
      throw new Error("Invalid API token (HTTP 401)");
    }
    throw new Error(`Status check failed (HTTP ${res.status})`);
  }

  const res = await requestUrl({
    url: `${settings.serverUrl}/api/v1/health`,
    method: "GET",
    throw: false
  });
  if (res.status !== 200 && res.status !== 503) {
    throw new Error(`Unexpected health status HTTP ${res.status}`);
  }
  return res.json as HealthResponse;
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
  // Snapshot settings at start so mid-backup edits cannot bypass URL/pin checks.
  const settings: PluginSettings = { ...params.settings };
  if (settings.backendMode === "github") {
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

  if (!settings.serverUrl) throw new Error("Backup server URL is not configured");
  if (!settings.apiToken) throw new Error("API token is not configured");
  if (!settings.passphrase) throw new Error("Vault passphrase is not configured");

  assertSafeServerUrl(settings.serverUrl, settings.allowInsecureHttp);

  const authHeaders = { Authorization: `Bearer ${settings.apiToken}` };

  // 1. Fetch format.json or initialize a new vault format (with format pinning check)
  onProgress?.("Checking server…");
  const formatRes = await requestUrl({
    url: `${settings.serverUrl}/api/v1/format`,
    method: "GET",
    headers: authHeaders,
    throw: false
  });

  let keys: VaultKeys;
  let newFormatToPublish: VaultFormat | undefined;

  if (formatRes.status === 200) {
    const remoteFormat = parseVaultFormat(formatRes.json);
    const remoteFingerprint = await computeFormatFingerprint(remoteFormat);

    if (settings.pinnedFormatSha256 && settings.pinnedFormatSha256 !== remoteFingerprint) {
      throw new Error(
        "Server returned a different format.json than previously pinned. Verify the server was not reset or tampered with, or clear the pinned fingerprint in plugin settings."
      );
    }

    if (
      params.cachedKeys &&
      JSON.stringify(params.cachedKeys.format) === JSON.stringify(remoteFormat)
    ) {
      keys = params.cachedKeys;
    } else {
      onProgress?.("Deriving key…");
      keys = await unlockVault(settings.passphrase, remoteFormat);
      onKeysResolved(keys);
    }

    if (!settings.pinnedFormatSha256) {
      await onFormatPinned(remoteFingerprint);
    }
  } else if (formatRes.status === 404) {
    if (settings.pinnedFormatSha256) {
      throw new Error(
        "Server reports an uninitialized repo (404), but this vault already has a pinned format fingerprint. Refusing silent re-initialization; verify server storage or reset the pin in settings."
      );
    }
    onProgress?.("Initializing new encrypted vault…");
    const created = await createNewVault(settings.passphrase);
    keys = created.keys;
    newFormatToPublish = created.format;
    onKeysResolved(keys);
  } else {
    throw new Error(`Failed to fetch format.json (HTTP ${formatRes.status})`);
  }

  // 2. Scan vault & compute deterministic blob IDs
  onProgress?.("Scanning vault…");
  const scanned = await scanVaultFiles(vault, pluginId, settings, pluginDir);
  const entries: ManifestFileEntry[] = [];
  const fileByPath = new Map<string, ScannedFile>();

  for (let i = 0; i < scanned.length; i++) {
    const item = scanned[i]!;
    if (i % 25 === 0) {
      onProgress?.(`Hashing ${i + 1}/${scanned.length}…`);
    }
    const bytes = await item.readBytes();
    try {
      const entry = await planFileEntry(keys, item.path, bytes, item.mtime);
      entries.push(entry);
      fileByPath.set(entry.path, item);
    } finally {
      bytes.fill(0);
    }
  }

  const manifest: VaultManifest = {
    version: 1,
    createdAt: new Date().toISOString(),
    vaultName: vault.getName(),
    files: entries
  };
  const snapshotTag = await computeSnapshotTag(keys, manifest);
  const requiredBlobIds = entries.flatMap((e) => e.blobs);

  // 3. Plan backup with server
  onProgress?.("Planning upload…");
  const planRes = await requestUrl({
    url: `${settings.serverUrl}/api/v1/backups/plan`,
    method: "POST",
    headers: { ...authHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({ snapshotTag, requiredBlobIds }),
    throw: false
  });
  if (planRes.status !== 200) {
    throw new Error(`Backup plan failed (HTTP ${planRes.status})`);
  }

  const plan = planRes.json as
    | { status: "up_to_date"; lastCommitSha: string | null }
    | { status: "needs_upload"; sessionId: string; missingBlobIds: string[] };

  if (plan.status === "up_to_date") {
    if (newFormatToPublish !== undefined) {
      throw new Error(
        "Server reported up_to_date for an uninitialized repository before format.json was published"
      );
    }
    return {
      status: "up_to_date",
      commitSha: plan.lastCommitSha,
      totalFiles: entries.length
    };
  }

  if (
    plan.status !== "needs_upload" ||
    typeof plan.sessionId !== "string" ||
    !/^[A-Za-z0-9_-]{8,128}$/.test(plan.sessionId) ||
    !Array.isArray(plan.missingBlobIds)
  ) {
    throw new Error("Server returned an invalid backup plan response");
  }

  // 4. Encrypt & upload only missing blobs (intersected with client-computed requiredBlobIds)
  const requiredSet = new Set(requiredBlobIds);
  const missingSet = new Set<string>();
  for (const id of plan.missingBlobIds) {
    if (typeof id === "string" && requiredSet.has(id)) {
      missingSet.add(id);
    }
  }
  const entriesNeedingUpload = entries.filter((e) => e.blobs.some((b) => missingSet.has(b)));
  let uploadedCount = 0;
  const totalMissing = missingSet.size;
  let cancelled = false;

  try {
    const concurrency = 4;
    const queue = [...entriesNeedingUpload];

    const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      while (!cancelled && queue.length > 0) {
        const entry = queue.shift()!;
        let plain: Uint8Array | null = null;
        try {
          const sourceFile = fileByPath.get(entry.path)!;
          plain = await sourceFile.readBytes();
          if (plain.byteLength !== entry.size || (await sha256Hex(plain)) !== entry.sha256) {
            throw new Error(
              `File "${entry.path}" changed while backup was running. Please retry the backup.`
            );
          }

          const encryptedBlobs = await encryptFileBlobs(keys, entry, plain, missingSet);
          plain.fill(0);
          plain = null;

          for (const blob of encryptedBlobs) {
            if (cancelled) return;
            const putRes = await requestUrl({
              url: `${settings.serverUrl}/api/v1/backups/${plan.sessionId}/blobs/${blob.blobId}`,
              method: "PUT",
              headers: {
                ...authHeaders,
                "Content-Type": "application/octet-stream"
              },
              body: toArrayBuffer(blob.bytes),
              throw: false
            });
            if (putRes.status !== 204) {
              throw new Error(`Blob upload failed (HTTP ${putRes.status})`);
            }
            uploadedCount += 1;
            if (!cancelled) {
              onProgress?.(`Uploading ${uploadedCount}/${totalMissing}…`);
            }
          }
        } catch (err) {
          cancelled = true;
          throw err;
        } finally {
          if (plain) plain.fill(0);
        }
      }
    });

    // Wait for all workers to finish before aborting session or committing.
    const settled = await Promise.allSettled(workers);
    const firstFailure = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (firstFailure) {
      throw firstFailure.reason;
    }

    // 5. Encrypt manifest & commit
    onProgress?.("Committing & pushing…");
    const manifestEnc = await encryptManifest(keys, manifest);
    const commitRes = await requestUrl({
      url: `${settings.serverUrl}/api/v1/backups/${plan.sessionId}/commit`,
      method: "POST",
      headers: { ...authHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        snapshotTag,
        activeBlobIds: requiredBlobIds,
        manifestBase64: bytesToBase64(manifestEnc),
        ...(newFormatToPublish ? { format: newFormatToPublish } : {})
      }),
      throw: false
    });

    if (commitRes.status !== 200) {
      const snippet = (commitRes.text ?? "").slice(0, 200);
      throw new Error(`Commit failed (HTTP ${commitRes.status}): ${snippet}`);
    }

    if (newFormatToPublish) {
      await onFormatPinned(await computeFormatFingerprint(newFormatToPublish));
    }

    const result = commitRes.json as {
      commitSha: string;
      addedBlobs: number;
      removedBlobs: number;
    };

    return {
      status: "committed",
      commitSha: result.commitSha,
      addedBlobs: result.addedBlobs,
      removedBlobs: result.removedBlobs,
      totalFiles: entries.length
    };
  } catch (err) {
    cancelled = true;
    await requestUrl({
      url: `${settings.serverUrl}/api/v1/backups/${plan.sessionId}`,
      method: "DELETE",
      headers: authHeaders,
      throw: false
    }).catch(() => {});
    throw err;
  }
}
