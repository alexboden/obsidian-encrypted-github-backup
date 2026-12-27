import {
  base64ToBytes,
  blobRepoPath,
  bytesToBase64,
  computeSnapshotTag,
  createNewVault,
  decryptManifest,
  encryptFileBlobs,
  encryptManifest,
  isValidBlobId,
  parseVaultFormat,
  planFileEntry,
  sha256Hex,
  unlockVault,
  type ManifestFileEntry,
  type VaultFormat,
  type VaultKeys,
  type VaultManifest
} from "@oegb/core";
import type { PluginSettings } from "./settings-model.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface HttpRequestParams {
  url: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  headers?: Record<string, string>;
  body?: string | ArrayBuffer;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  text: string;
  json: unknown;
}

export type HttpRequester = (params: HttpRequestParams) => Promise<HttpResponse>;

export interface ScannedVaultFile {
  path: string;
  mtime: number;
  readBytes(): Promise<Uint8Array>;
}

export interface GithubRateLimitInfo {
  limit: number;
  used: number;
  remaining: number;
  resetAt: number;
}

export interface GithubBackupResult {
  status: "up_to_date" | "committed";
  commitSha?: string | null;
  addedBlobs?: number;
  removedBlobs?: number;
  totalFiles: number;
  repoSizeKiB?: number;
  rateLimit?: GithubRateLimitInfo;
}

export interface GithubHealthResult {
  ok: boolean;
  initialized: boolean;
  lastCommitSha?: string | null;
  blobCount?: number;
  repoSizeKiB?: number;
  rateLimit?: GithubRateLimitInfo;
}

interface TreeEntry {
  path: string;
  mode: string;
  type: "blob" | "tree" | "commit";
  sha: string;
}

interface RemoteRepoState {
  emptyRepo: boolean;
  headSha: string | null;
  formatBlobSha: string | null;
  manifestBlobSha: string | null;
  existingBlobs: Map<string, string>;
  otherEntries: TreeEntry[];
}

const OWNER_REPO_SEG_RE = /^[A-Za-z0-9_.-]{1,100}$/;
const BLOB_PATH_RE = /^blobs\/([0-9a-f]{2})\/([0-9a-f]{64}(?:\.p[0-9]{1,6})?)\.enc$/;
const MANAGED_README_MARKER = "<!-- oegb:managed-readme -->";
const DEFAULT_CHECKPOINT_BATCH_SIZE = 75;
const DEFAULT_WRITE_PACING_THRESHOLD = 20;
const DEFAULT_WRITE_DELAY_MS = 800;
const MAX_WRITE_DELAY_MS = 3_000;
const MAX_RETRY_WAIT_MS = 120_000;
const MAX_REQUEST_ATTEMPTS = 6;

interface GithubRequestOptions {
  onProgress?: (message: string) => void;
  onRateLimited?: () => void;
  onRateLimitUpdate?: (info: GithubRateLimitInfo) => void;
  sleepFn?: (ms: number) => Promise<void>;
}

export function parseGithubRepo(raw: string): { owner: string; repo: string } {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) {
    throw new Error("GitHub repository is not configured (expected owner/repo)");
  }

  let candidate = trimmed;
  if (/^https?:\/\//i.test(candidate)) {
    let parsed: URL;
    try {
      parsed = new URL(candidate);
    } catch {
      throw new Error("Invalid GitHub repository URL");
    }
    if (
      parsed.protocol !== "https:" ||
      parsed.hostname.toLowerCase() !== "github.com" ||
      parsed.search ||
      parsed.hash ||
      parsed.username ||
      parsed.password
    ) {
      throw new Error("GitHub repository must be owner/repo or https://github.com/owner/repo");
    }
    candidate = parsed.pathname.replace(/^\/+|\/+$/g, "");
  }

  if (candidate.endsWith(".git")) {
    candidate = candidate.slice(0, -4);
  }

  const parts = candidate.split("/");
  if (parts.length !== 2) {
    throw new Error("GitHub repository must be in owner/repo format");
  }
  const [owner, repo] = parts as [string, string];
  if (
    !OWNER_REPO_SEG_RE.test(owner) ||
    !OWNER_REPO_SEG_RE.test(repo) ||
    owner === "." ||
    owner === ".." ||
    repo === "." ||
    repo === ".."
  ) {
    throw new Error("Invalid GitHub owner or repository name");
  }
  return { owner, repo };
}

function hasUnsafeBranchChars(branch: string): boolean {
  for (let i = 0; i < branch.length; i++) {
    const code = branch.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return /[~^:?*[\\]/.test(branch);
}

export function validateGithubBranch(raw: string): string {
  const branch = raw.trim();
  if (!branch) {
    throw new Error("GitHub branch name cannot be empty");
  }
  if (
    branch.length > 200 ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.endsWith(".") ||
    branch.includes("..") ||
    branch.includes("@{") ||
    hasUnsafeBranchChars(branch)
  ) {
    throw new Error(`Invalid GitHub branch name: ${branch}`);
  }
  for (const seg of branch.split("/")) {
    if (!seg || seg === "." || seg === "..") {
      throw new Error(`Invalid GitHub branch name: ${branch}`);
    }
  }
  return branch;
}

function encodeBranchRef(branch: string): string {
  return branch
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

export function formatRepoSizeKiB(kib: number): string {
  if (kib < 1024) return `${Math.round(kib)} KB`;
  if (kib < 1024 * 1024) return `${(kib / 1024).toFixed(1)} MB`;
  return `${(kib / (1024 * 1024)).toFixed(2)} GB`;
}

export function buildBackupRepoReadme(params: {
  owner: string;
  repo: string;
  branch: string;
  blobCount: number;
  updatedAtIso: string;
  repoSizeKiB?: number;
  rateLimit?: GithubRateLimitInfo;
}): string {
  const { owner, repo, branch, blobCount, updatedAtIso, repoSizeKiB, rateLimit } = params;
  const repoSlug = `${owner}/${repo}`;
  const repoUrl = `https://github.com/${owner}/${repo}.git`;

  const statusRows: string[] = [
    `| Last snapshot (UTC) | \`${updatedAtIso.slice(0, 19).replace("T", " ")} UTC\` |`,
    `| Branch | \`${branch}\` |`,
    `| Encrypted blobs | ${blobCount.toLocaleString()} |`
  ];
  if (repoSizeKiB !== undefined) {
    const pctOfRecommended = Math.min(999, Math.round((repoSizeKiB / (1024 * 1024)) * 100));
    statusRows.push(
      `| Repository size | ${formatRepoSizeKiB(repoSizeKiB)} (${pctOfRecommended}% of GitHub's ~1 GB recommended limit) |`
    );
  }
  if (rateLimit) {
    const pct = Math.min(100, Math.round((rateLimit.used / rateLimit.limit) * 100));
    const resetUtc =
      rateLimit.resetAt > 0
        ? `, resets ${new Date(rateLimit.resetAt).toISOString().slice(11, 16)} UTC`
        : "";
    statusRows.push(
      `| GitHub API quota (at commit) | ${rateLimit.used.toLocaleString()} / ${rateLimit.limit.toLocaleString()} used (${pct}%, ${rateLimit.remaining.toLocaleString()} remaining${resetUtc}) |`
    );
  }

  return `${MANAGED_README_MARKER}
# Encrypted Obsidian Vault Backup

This repository stores client-side encrypted snapshots created by [**Encrypted GitHub Backup**](https://community.obsidian.md/plugins/encrypted-github-backup) for Obsidian ([plugin source](https://github.com/alexboden/obsidian-encrypted-github-backup)).

All note contents, attachments, filenames, and folder paths are encrypted locally (\`Argon2id\` + \`HKDF-SHA256\` + \`AES-256-GCM\`) before upload. Only \`format.json\`, \`manifest.enc\`, and opaque ciphertext files under \`blobs/\` are stored here.

## Backup Status

| Metric | Value |
| --- | --- |
${statusRows.join("\n")}

## How to Decrypt & Restore

> You will need your **vault passphrase** to decrypt any snapshot. It is never stored in this repository and cannot be recovered if lost.

### Option 1: In the browser (recommended)

Open **[obsidian-backup.alexboden.ca](https://obsidian-backup.alexboden.ca)** — decryption and integrity verification run 100% locally in your browser:

1. **GitHub Repo tab:** Enter \`${repoSlug}\` (expand options to pick a branch/commit or add a read-only GitHub token if this repo is private), enter your **vault passphrase**, and click **Decrypt & Download Vault (.zip)**.
2. **Local ZIP / Folder tab:** Download this repo as a \`.zip\` from GitHub (or clone it locally) and select it for completely offline browser recovery.

### Option 2: Offline in the terminal (CLI)

Use the standalone offline recovery CLI ([obsidian-encrypted-github-backup-cli](https://github.com/alexboden/obsidian-encrypted-github-backup-cli)):

\`\`\`bash
git clone ${repoUrl} /tmp/vault-backup
git clone https://github.com/alexboden/obsidian-encrypted-github-backup-cli.git
cd obsidian-encrypted-github-backup-cli
npm install && npm run build
node dist/index.js verify --repo /tmp/vault-backup
node dist/index.js restore --repo /tmp/vault-backup --out ./restored-vault
\`\`\`

To export a decrypted \`.zip\` instead of a folder:

\`\`\`bash
node dist/index.js restore-zip --repo /tmp/vault-backup --out ./restored-vault.zip
\`\`\`

## Links

- Browser decryptor: [obsidian-backup.alexboden.ca](https://obsidian-backup.alexboden.ca)
- Plugin setup guide: [obsidian-backup.alexboden.ca/setup/](https://obsidian-backup.alexboden.ca/setup/)
- Obsidian Community plugin: [community.obsidian.md/plugins/encrypted-github-backup](https://community.obsidian.md/plugins/encrypted-github-backup)
- Plugin source code: [github.com/alexboden/obsidian-encrypted-github-backup](https://github.com/alexboden/obsidian-encrypted-github-backup)
- Offline recovery CLI: [github.com/alexboden/obsidian-encrypted-github-backup-cli](https://github.com/alexboden/obsidian-encrypted-github-backup-cli)
`;
}

function headerValue(headers: Record<string, string>, name: string): string | undefined {
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v;
  }
  return undefined;
}

function sleep(ms: number): Promise<void> {
  if (typeof window === "undefined") {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

async function computeFormatFingerprint(format: VaultFormat): Promise<string> {
  return sha256Hex(encoder.encode(JSON.stringify(parseVaultFormat(format))));
}

function extractApiMessage(res: HttpResponse): string {
  if (res.json && typeof res.json === "object" && "message" in res.json) {
    const msg = (res.json as { message?: unknown }).message;
    if (typeof msg === "string" && msg.trim().length > 0) {
      return msg.trim().slice(0, 200);
    }
  }
  return (res.text ?? "").trim().slice(0, 200);
}

function parseRateLimitHeaders(headers: Record<string, string>): GithubRateLimitInfo | undefined {
  const limitRaw = headerValue(headers, "x-ratelimit-limit");
  const remainingRaw = headerValue(headers, "x-ratelimit-remaining");
  if (!limitRaw || !remainingRaw) return undefined;

  const limit = Number.parseInt(limitRaw, 10);
  const remaining = Number.parseInt(remainingRaw, 10);
  if (!Number.isFinite(limit) || limit <= 0 || !Number.isFinite(remaining) || remaining < 0) {
    return undefined;
  }

  const usedRaw = headerValue(headers, "x-ratelimit-used");
  const parsedUsed = usedRaw ? Number.parseInt(usedRaw, 10) : Number.NaN;
  const used =
    Number.isFinite(parsedUsed) && parsedUsed >= 0 ? parsedUsed : Math.max(0, limit - remaining);

  const resetRaw = headerValue(headers, "x-ratelimit-reset");
  const parsedReset = resetRaw ? Number.parseInt(resetRaw, 10) : Number.NaN;
  const resetAt = Number.isFinite(parsedReset) && parsedReset > 0 ? parsedReset * 1000 : 0;

  return { limit, used, remaining, resetAt };
}

function computeRateLimitDelay(
  res: HttpResponse,
  attempt: number
): { isRateLimited: boolean; delayMs: number; resetHint?: string } {
  const retryAfterRaw = headerValue(res.headers, "retry-after");
  const remainingRaw = headerValue(res.headers, "x-ratelimit-remaining");
  const resetRaw = headerValue(res.headers, "x-ratelimit-reset");
  const apiMessage = extractApiMessage(res);

  const hasRetryAfter = retryAfterRaw !== undefined && retryAfterRaw.trim().length > 0;
  const isPrimaryExhausted = res.status === 403 && remainingRaw === "0";
  const isSecondaryMessage =
    (res.status === 403 || res.status === 429) && /rate\s*limit/i.test(apiMessage);
  const isRateLimited =
    res.status === 429 ||
    (res.status === 403 && hasRetryAfter) ||
    isPrimaryExhausted ||
    isSecondaryMessage;

  if (!isRateLimited) {
    return { isRateLimited: false, delayMs: 0 };
  }

  if (hasRetryAfter) {
    const retrySec = Number.parseInt(retryAfterRaw!, 10);
    if (Number.isFinite(retrySec) && retrySec > 0) {
      return { isRateLimited: true, delayMs: retrySec * 1000 };
    }
  }

  if (isPrimaryExhausted && resetRaw) {
    const resetSec = Number.parseInt(resetRaw, 10);
    if (Number.isFinite(resetSec) && resetSec > 0) {
      const waitMs = Math.max(1_000, resetSec * 1000 - Date.now() + 1_000);
      const resetTime = new Date(resetSec * 1000).toTimeString().slice(0, 5);
      return { isRateLimited: true, delayMs: waitMs, resetHint: `resets around ${resetTime}` };
    }
  }

  // GitHub secondary rate-limit guidance: wait at least 60s before retrying, backing off on repeats.
  const fallbackMs = Math.min(60_000 * (attempt + 1), MAX_RETRY_WAIT_MS);
  return { isRateLimited: true, delayMs: fallbackMs };
}

async function githubRequest(
  request: HttpRequester,
  token: string,
  method: HttpRequestParams["method"],
  apiPath: string,
  body?: unknown,
  options?: GithubRequestOptions
): Promise<HttpResponse> {
  const url = `https://api.github.com${apiPath}`;
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": "2022-11-28"
  };
  let serializedBody: string | undefined;
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    serializedBody = JSON.stringify(body);
  }
  const doSleep = options?.sleepFn ?? sleep;

  for (let attempt = 0; attempt < MAX_REQUEST_ATTEMPTS; attempt++) {
    const res = await request({
      url,
      method,
      headers,
      ...(serializedBody !== undefined ? { body: serializedBody } : {})
    });

    const rateLimitInfo = parseRateLimitHeaders(res.headers);
    if (rateLimitInfo) {
      options?.onRateLimitUpdate?.(rateLimitInfo);
    }

    const rateInfo = computeRateLimitDelay(res, attempt);
    const isTransient = res.status === 502 || res.status === 503 || res.status === 504;

    if (rateInfo.isRateLimited) {
      options?.onRateLimited?.();
      if (rateInfo.delayMs > MAX_RETRY_WAIT_MS) {
        const hint = rateInfo.resetHint ?? `retry after ${Math.ceil(rateInfo.delayMs / 1000)}s`;
        throw new Error(
          `GitHub rate limit exceeded (${hint}). Any checkpointed blobs are saved; retry later to resume.`
        );
      }
      if (attempt < MAX_REQUEST_ATTEMPTS - 1) {
        const waitSec = Math.ceil(rateInfo.delayMs / 1000);
        options?.onProgress?.(`Rate limited — waiting ${waitSec}s…`);
        await doSleep(rateInfo.delayMs);
        continue;
      }
    }

    if (isTransient && attempt < MAX_REQUEST_ATTEMPTS - 1) {
      await doSleep(1_000 * (attempt + 1));
      continue;
    }

    return res;
  }

  throw new Error("GitHub API request exceeded retry attempts");
}

async function fetchGitBlobBytes(
  request: HttpRequester,
  token: string,
  owner: string,
  repo: string,
  blobSha: string,
  options?: GithubRequestOptions
): Promise<Uint8Array> {
  const res = await githubRequest(
    request,
    token,
    "GET",
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/blobs/${encodeURIComponent(blobSha)}`,
    undefined,
    options
  );
  if (res.status !== 200) {
    throw new Error(`Failed to fetch GitHub blob (HTTP ${res.status}): ${extractApiMessage(res)}`);
  }
  const data = res.json as { content?: unknown; encoding?: unknown };
  if (typeof data?.content !== "string") {
    throw new Error("GitHub blob response is missing content");
  }
  if (data.encoding === "base64") {
    return base64ToBytes(data.content);
  }
  if (data.encoding === "utf-8") {
    return encoder.encode(data.content);
  }
  throw new Error(`Unsupported GitHub blob encoding: ${String(data.encoding)}`);
}

async function createGitBlob(
  request: HttpRequester,
  token: string,
  owner: string,
  repo: string,
  bytes: Uint8Array,
  options?: GithubRequestOptions
): Promise<string> {
  const res = await githubRequest(
    request,
    token,
    "POST",
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/blobs`,
    {
      content: bytesToBase64(bytes),
      encoding: "base64"
    },
    options
  );
  if (res.status !== 201) {
    throw new Error(`Failed to upload GitHub blob (HTTP ${res.status}): ${extractApiMessage(res)}`);
  }
  const data = res.json as { sha?: unknown };
  if (typeof data?.sha !== "string" || !/^[0-9a-f]{40}$/i.test(data.sha)) {
    throw new Error("GitHub blob upload returned invalid SHA");
  }
  return data.sha;
}

async function inspectGithubRepo(
  request: HttpRequester,
  token: string,
  owner: string,
  repo: string,
  branch: string,
  options?: GithubRequestOptions
): Promise<RemoteRepoState> {
  const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const refRes = await githubRequest(
    request,
    token,
    "GET",
    `${repoPath}/git/ref/heads/${encodeBranchRef(branch)}`,
    undefined,
    options
  );

  if (refRes.status === 409) {
    return {
      emptyRepo: true,
      headSha: null,
      formatBlobSha: null,
      manifestBlobSha: null,
      existingBlobs: new Map(),
      otherEntries: []
    };
  }

  if (refRes.status === 404) {
    const repoRes = await githubRequest(request, token, "GET", repoPath, undefined, options);
    if (repoRes.status === 401) {
      throw new Error("GitHub token is invalid or expired (HTTP 401)");
    }
    if (repoRes.status === 403) {
      throw new Error(`GitHub token lacks access to ${owner}/${repo} (HTTP 403)`);
    }
    if (repoRes.status === 404) {
      throw new Error(`GitHub repository ${owner}/${repo} was not found or token lacks access`);
    }
    if (repoRes.status !== 200) {
      throw new Error(`GitHub repo check failed (HTTP ${repoRes.status}): ${extractApiMessage(repoRes)}`);
    }

    const commitsRes = await githubRequest(
      request,
      token,
      "GET",
      `${repoPath}/commits?per_page=1`,
      undefined,
      options
    );
    if (commitsRes.status === 409) {
      return {
        emptyRepo: true,
        headSha: null,
        formatBlobSha: null,
        manifestBlobSha: null,
        existingBlobs: new Map(),
        otherEntries: []
      };
    }

    const repoMeta = repoRes.json as { default_branch?: unknown };
    const defaultBranch = typeof repoMeta?.default_branch === "string" ? repoMeta.default_branch : "main";
    throw new Error(
      `Branch "${branch}" does not exist in ${owner}/${repo} (default branch is "${defaultBranch}").`
    );
  }

  if (refRes.status === 401) {
    throw new Error("GitHub token is invalid or expired (HTTP 401)");
  }
  if (refRes.status === 403) {
    throw new Error(`GitHub token lacks access to ${owner}/${repo} (HTTP 403)`);
  }
  if (refRes.status !== 200) {
    throw new Error(`Failed to read branch "${branch}" (HTTP ${refRes.status}): ${extractApiMessage(refRes)}`);
  }

  const refData = refRes.json as { object?: { sha?: unknown } };
  const headSha = refData?.object?.sha;
  if (typeof headSha !== "string" || !/^[0-9a-f]{40}$/i.test(headSha)) {
    throw new Error("GitHub ref response is missing commit SHA");
  }

  const commitRes = await githubRequest(
    request,
    token,
    "GET",
    `${repoPath}/git/commits/${encodeURIComponent(headSha)}`,
    undefined,
    options
  );
  if (commitRes.status !== 200) {
    throw new Error(`Failed to read HEAD commit (HTTP ${commitRes.status}): ${extractApiMessage(commitRes)}`);
  }
  const commitData = commitRes.json as { tree?: { sha?: unknown } };
  const treeSha = commitData?.tree?.sha;
  if (typeof treeSha !== "string" || !/^[0-9a-f]{40}$/i.test(treeSha)) {
    throw new Error("GitHub commit response is missing tree SHA");
  }

  const treeRes = await githubRequest(
    request,
    token,
    "GET",
    `${repoPath}/git/trees/${encodeURIComponent(treeSha)}?recursive=1`,
    undefined,
    options
  );
  if (treeRes.status !== 200) {
    throw new Error(`Failed to read repository tree (HTTP ${treeRes.status}): ${extractApiMessage(treeRes)}`);
  }

  const treeData = treeRes.json as { tree?: unknown; truncated?: boolean };
  let formatBlobSha: string | null = null;
  let manifestBlobSha: string | null = null;
  const existingBlobs = new Map<string, string>();
  const otherEntries: TreeEntry[] = [];

  if (treeData.truncated === true) {
    // Fallback for very large repositories: walk root tree and blobs/<xx> shard trees non-recursively.
    const rootTreeRes = await githubRequest(
      request,
      token,
      "GET",
      `${repoPath}/git/trees/${encodeURIComponent(treeSha)}`,
      undefined,
      options
    );
    if (rootTreeRes.status !== 200) {
      throw new Error(`Failed to read root tree (HTTP ${rootTreeRes.status})`);
    }
    const rootItems = ((rootTreeRes.json as { tree?: unknown[] }).tree ?? []) as TreeEntry[];
    let blobsTreeSha: string | null = null;
    for (const item of rootItems) {
      if (item.path === "format.json" && item.type === "blob") {
        formatBlobSha = item.sha;
      } else if (item.path === "manifest.enc" && item.type === "blob") {
        manifestBlobSha = item.sha;
      } else if (item.path === "blobs" && item.type === "tree") {
        blobsTreeSha = item.sha;
      } else if (item.type === "blob" || item.type === "tree" || item.type === "commit") {
        otherEntries.push({
          path: item.path,
          mode: item.mode,
          type: item.type,
          sha: item.sha
        });
      }
    }

    if (blobsTreeSha) {
      const blobsTreeRes = await githubRequest(
        request,
        token,
        "GET",
        `${repoPath}/git/trees/${encodeURIComponent(blobsTreeSha)}`,
        undefined,
        options
      );
      if (blobsTreeRes.status !== 200) {
        throw new Error(`Failed to read blobs tree (HTTP ${blobsTreeRes.status})`);
      }
      const shardItems = ((blobsTreeRes.json as { tree?: unknown[] }).tree ?? []) as TreeEntry[];
      for (const shard of shardItems) {
        if (shard.type !== "tree" || !/^[0-9a-f]{2}$/.test(shard.path)) continue;
        const shardRes = await githubRequest(
          request,
          token,
          "GET",
          `${repoPath}/git/trees/${encodeURIComponent(shard.sha)}`,
          undefined,
          options
        );
        if (shardRes.status !== 200) {
          throw new Error(`Failed to read blobs/${shard.path} tree (HTTP ${shardRes.status})`);
        }
        const blobItems = ((shardRes.json as { tree?: unknown[] }).tree ?? []) as TreeEntry[];
        for (const blobItem of blobItems) {
          if (blobItem.type !== "blob") continue;
          const fullPath = `blobs/${shard.path}/${blobItem.path}`;
          const match = BLOB_PATH_RE.exec(fullPath);
          if (match && match[1] === match[2]!.slice(0, 2) && isValidBlobId(match[2]!)) {
            existingBlobs.set(match[2]!, blobItem.sha);
          }
        }
      }
    }
  } else {
    const items = (Array.isArray(treeData.tree) ? treeData.tree : []) as TreeEntry[];
    for (const item of items) {
      if (item.type === "tree") continue;
      if (item.path === "format.json" && item.type === "blob") {
        formatBlobSha = item.sha;
        continue;
      }
      if (item.path === "manifest.enc" && item.type === "blob") {
        manifestBlobSha = item.sha;
        continue;
      }
      if (item.path.startsWith("blobs/")) {
        if (item.type === "blob") {
          const match = BLOB_PATH_RE.exec(item.path);
          if (match && match[1] === match[2]!.slice(0, 2) && isValidBlobId(match[2]!)) {
            existingBlobs.set(match[2]!, item.sha);
          }
        }
        continue;
      }
      if (item.type === "blob" || item.type === "commit") {
        otherEntries.push({
          path: item.path,
          mode: item.mode,
          type: item.type,
          sha: item.sha
        });
      }
    }
  }

  return {
    emptyRepo: false,
    headSha,
    formatBlobSha,
    manifestBlobSha,
    existingBlobs,
    otherEntries
  };
}

export async function fetchGithubHealth(
  settings: PluginSettings,
  request: HttpRequester
): Promise<GithubHealthResult> {
  if (!settings.githubToken) {
    throw new Error("GitHub token is not configured");
  }
  const { owner, repo } = parseGithubRepo(settings.githubRepo);
  const branch = validateGithubBranch(settings.githubBranch || "main");
  let latestRateLimit: GithubRateLimitInfo | undefined;
  const healthReqOpts: GithubRequestOptions = {
    onRateLimitUpdate: (info) => {
      latestRateLimit = info;
    }
  };

  const repoRes = await githubRequest(
    request,
    settings.githubToken,
    "GET",
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
    undefined,
    healthReqOpts
  );
  if (repoRes.status === 401) {
    throw new Error("GitHub token is invalid or expired (HTTP 401)");
  }
  if (repoRes.status === 403) {
    throw new Error(`GitHub token lacks access to ${owner}/${repo} (HTTP 403)`);
  }
  if (repoRes.status === 404) {
    throw new Error(`GitHub repository ${owner}/${repo} was not found or token lacks access`);
  }
  if (repoRes.status !== 200) {
    throw new Error(`GitHub check failed (HTTP ${repoRes.status}): ${extractApiMessage(repoRes)}`);
  }

  const repoMeta = repoRes.json as { permissions?: { push?: boolean }; size?: unknown };
  if (repoMeta?.permissions && repoMeta.permissions.push === false) {
    throw new Error(
      `GitHub token does not have write access (Contents: Read and write) to ${owner}/${repo}`
    );
  }
  const repoSizeKiB =
    typeof repoMeta?.size === "number" && Number.isFinite(repoMeta.size) && repoMeta.size >= 0
      ? repoMeta.size
      : undefined;

  const state = await inspectGithubRepo(
    request,
    settings.githubToken,
    owner,
    repo,
    branch,
    healthReqOpts
  );
  return {
    ok: true,
    initialized: Boolean(state.formatBlobSha),
    lastCommitSha: state.headSha,
    blobCount: state.existingBlobs.size,
    ...(repoSizeKiB !== undefined ? { repoSizeKiB } : {}),
    ...(latestRateLimit ? { rateLimit: latestRateLimit } : {})
  };
}

export async function executeGithubBackup(params: {
  settings: PluginSettings;
  vaultName: string;
  scanned: ScannedVaultFile[];
  cachedKeys: VaultKeys | null;
  onKeysResolved: (keys: VaultKeys) => void;
  onFormatPinned: (sha256: string) => Promise<void>;
  onProgress?: (message: string) => void;
  request: HttpRequester;
  checkpointBatchSize?: number;
  writeDelayMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
}): Promise<GithubBackupResult> {
  const {
    settings,
    vaultName,
    scanned,
    cachedKeys,
    onKeysResolved,
    onFormatPinned,
    onProgress,
    request
  } = params;
  const doSleep = params.sleepFn ?? sleep;
  const checkpointBatchSize = Math.max(
    1,
    Math.floor(params.checkpointBatchSize ?? DEFAULT_CHECKPOINT_BATCH_SIZE)
  );

  if (!settings.githubToken) throw new Error("GitHub token is not configured");
  if (!settings.passphrase) throw new Error("Vault passphrase is not configured");

  const { owner, repo } = parseGithubRepo(settings.githubRepo);
  const branch = validateGithubBranch(settings.githubBranch || "main");
  const token = settings.githubToken;
  const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  let latestRateLimit: GithubRateLimitInfo | undefined;
  let currentWriteDelayMs = 0;

  const requestOpts: GithubRequestOptions = {
    onProgress,
    sleepFn: doSleep,
    onRateLimited: () => {
      currentWriteDelayMs = Math.min(
        Math.max(Math.round(currentWriteDelayMs * 1.5), 1_200),
        MAX_WRITE_DELAY_MS
      );
    },
    onRateLimitUpdate: (info) => {
      latestRateLimit = info;
    }
  };

  // 1. Inspect GitHub repo & resolve format.json + keys (with SHA-256 format pinning)
  onProgress?.("Checking GitHub…");
  const state = await inspectGithubRepo(request, token, owner, repo, branch, requestOpts);

  let keys: VaultKeys;
  let newFormatToPublish: VaultFormat | undefined;
  let formatBlobSha = state.formatBlobSha;
  let formatPinnedThisRun = false;

  if (formatBlobSha) {
    const formatBytes = await fetchGitBlobBytes(
      request,
      token,
      owner,
      repo,
      formatBlobSha,
      requestOpts
    );
    const remoteFormat = parseVaultFormat(JSON.parse(decoder.decode(formatBytes)));
    const remoteFingerprint = await computeFormatFingerprint(remoteFormat);

    if (settings.pinnedFormatSha256 && settings.pinnedFormatSha256 !== remoteFingerprint) {
      throw new Error(
        "GitHub repository returned a different format.json than previously pinned. Verify the repo was not reset or tampered with, or clear the pinned fingerprint in plugin settings."
      );
    }

    if (
      cachedKeys &&
      JSON.stringify(cachedKeys.format) === JSON.stringify(remoteFormat)
    ) {
      keys = cachedKeys;
    } else {
      onProgress?.("Deriving key…");
      keys = await unlockVault(settings.passphrase, remoteFormat);
      onKeysResolved(keys);
    }

    if (!settings.pinnedFormatSha256) {
      await onFormatPinned(remoteFingerprint);
      formatPinnedThisRun = true;
    }
  } else {
    if (settings.pinnedFormatSha256) {
      throw new Error(
        "GitHub repository has no format.json, but this vault already has a pinned format fingerprint. Refusing silent re-initialization; verify repo/branch or reset the pin in settings."
      );
    }
    onProgress?.("Initializing new encrypted vault…");
    const created = await createNewVault(settings.passphrase);
    keys = created.keys;
    newFormatToPublish = created.format;
    onKeysResolved(keys);
  }

  // 2. Hash scanned files & plan deterministic blob IDs
  const entries: ManifestFileEntry[] = [];
  const fileByPath = new Map<string, ScannedVaultFile>();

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
    vaultName,
    files: entries
  };
  const snapshotTag = await computeSnapshotTag(keys, manifest);
  const requiredBlobIds = entries.flatMap((e) => e.blobs);
  const requiredSet = new Set(requiredBlobIds);

  // 3. Check if already up to date (decrypt remote manifest.enc to verify exact snapshot tag & blobs)
  const existingReadmeEntry = state.otherEntries.find(
    (e) => e.path.toLowerCase() === "readme.md" && e.type === "blob"
  );
  if (!newFormatToPublish && state.manifestBlobSha && existingReadmeEntry) {
    let allBlobsPresent = state.existingBlobs.size === requiredSet.size;
    if (allBlobsPresent) {
      for (const id of requiredSet) {
        if (!state.existingBlobs.has(id)) {
          allBlobsPresent = false;
          break;
        }
      }
    }
    if (allBlobsPresent) {
      onProgress?.("Checking snapshot…");
      try {
        const remoteManifestEnc = await fetchGitBlobBytes(
          request,
          token,
          owner,
          repo,
          state.manifestBlobSha,
          requestOpts
        );
        const remoteManifest = await decryptManifest(keys, remoteManifestEnc);
        const remoteTag = await computeSnapshotTag(keys, remoteManifest);
        if (remoteTag === snapshotTag) {
          return {
            status: "up_to_date",
            commitSha: state.headSha,
            totalFiles: entries.length,
            ...(latestRateLimit ? { rateLimit: latestRateLimit } : {})
          };
        }
      } catch {
        // If remote manifest cannot be decoded/verified, proceed to write a fresh consistent snapshot.
      }
    }
  }

  // 4. Bootstrap completely empty repository with format.json via Contents API
  let parentCommitSha = state.headSha;
  if (state.emptyRepo) {
    if (!newFormatToPublish) {
      throw new Error("Cannot initialize empty GitHub repository without format.json");
    }
    onProgress?.("Initializing GitHub repository…");
    const formatJsonBytes = encoder.encode(`${JSON.stringify(newFormatToPublish, null, 2)}\n`);
    const initRes = await githubRequest(
      request,
      token,
      "PUT",
      `${repoPath}/contents/format.json`,
      {
        message: "Initialize encrypted vault format",
        content: bytesToBase64(formatJsonBytes),
        branch
      },
      requestOpts
    );
    if (initRes.status !== 201 && initRes.status !== 200) {
      throw new Error(
        `Failed to initialize GitHub repository (HTTP ${initRes.status}): ${extractApiMessage(initRes)}`
      );
    }
    const initData = initRes.json as {
      commit?: { sha?: unknown };
      content?: { sha?: unknown };
    };
    if (
      typeof initData?.commit?.sha !== "string" ||
      typeof initData?.content?.sha !== "string"
    ) {
      throw new Error("GitHub repository initialization returned incomplete metadata");
    }
    parentCommitSha = initData.commit.sha;
    formatBlobSha = initData.content.sha;
    await onFormatPinned(await computeFormatFingerprint(newFormatToPublish));
    formatPinnedThisRun = true;
  }

  if (!parentCommitSha) {
    throw new Error("Missing parent commit SHA for GitHub backup commit");
  }

  // 5. Encrypt & upload only missing blobs to GitHub Git Data API
  const missingSet = new Set<string>();
  for (const id of requiredSet) {
    if (!state.existingBlobs.has(id)) {
      missingSet.add(id);
    }
  }

  let removedBlobs = 0;
  for (const id of state.existingBlobs.keys()) {
    if (!requiredSet.has(id)) {
      removedBlobs += 1;
    }
  }

  const entriesNeedingUpload = entries.filter((e) => e.blobs.some((b) => missingSet.has(b)));
  const uploadedBlobShas = new Map<string, string>();
  const totalMissing = missingSet.size;
  let uploadedCount = 0;
  let blobsSinceCheckpoint = 0;
  currentWriteDelayMs =
    params.writeDelayMs !== undefined
      ? Math.max(0, params.writeDelayMs)
      : totalMissing > DEFAULT_WRITE_PACING_THRESHOLD
        ? DEFAULT_WRITE_DELAY_MS
        : 0;

  const commitTreeAndFastForward = async (
    treeEntries: TreeEntry[],
    message: string
  ): Promise<string> => {
    const createTreeRes = await githubRequest(
      request,
      token,
      "POST",
      `${repoPath}/git/trees`,
      { tree: treeEntries },
      requestOpts
    );
    if (createTreeRes.status !== 201) {
      throw new Error(
        `Failed to create GitHub tree (HTTP ${createTreeRes.status}): ${extractApiMessage(createTreeRes)}`
      );
    }
    const newTreeSha = (createTreeRes.json as { sha?: unknown })?.sha;
    if (typeof newTreeSha !== "string") {
      throw new Error("GitHub tree creation returned invalid SHA");
    }

    const createCommitRes = await githubRequest(
      request,
      token,
      "POST",
      `${repoPath}/git/commits`,
      {
        message,
        tree: newTreeSha,
        parents: [parentCommitSha!]
      },
      requestOpts
    );
    if (createCommitRes.status !== 201) {
      throw new Error(
        `Failed to create GitHub commit (HTTP ${createCommitRes.status}): ${extractApiMessage(createCommitRes)}`
      );
    }
    const newCommitSha = (createCommitRes.json as { sha?: unknown })?.sha;
    if (typeof newCommitSha !== "string") {
      throw new Error("GitHub commit creation returned invalid SHA");
    }

    const updateRefRes = await githubRequest(
      request,
      token,
      "PATCH",
      `${repoPath}/git/refs/heads/${encodeBranchRef(branch)}`,
      {
        sha: newCommitSha,
        force: false
      },
      requestOpts
    );
    if (updateRefRes.status === 422) {
      throw new Error(
        "Remote branch was updated by another backup while this backup was running. Please retry."
      );
    }
    if (updateRefRes.status !== 200) {
      throw new Error(
        `Failed to update branch "${branch}" (HTTP ${updateRefRes.status}): ${extractApiMessage(updateRefRes)}`
      );
    }

    return newCommitSha;
  };

  const ensureFormatBlobUploaded = async (): Promise<string> => {
    if (newFormatToPublish && !formatBlobSha) {
      const formatJsonBytes = encoder.encode(`${JSON.stringify(newFormatToPublish, null, 2)}\n`);
      formatBlobSha = await createGitBlob(
        request,
        token,
        owner,
        repo,
        formatJsonBytes,
        requestOpts
      );
    }
    if (!formatBlobSha) {
      throw new Error("Missing format.json blob SHA");
    }
    return formatBlobSha;
  };

  const commitCheckpoint = async (): Promise<void> => {
    onProgress?.(`Saving checkpoint (${uploadedCount}/${totalMissing})…`);
    const activeFormatSha = await ensureFormatBlobUploaded();
    const mergedBlobs = new Map<string, string>(state.existingBlobs);
    for (const [id, sha] of uploadedBlobShas) {
      mergedBlobs.set(id, sha);
    }

    const checkpointTree: TreeEntry[] = [
      ...state.otherEntries,
      { path: "format.json", mode: "100644", type: "blob", sha: activeFormatSha }
    ];
    if (state.manifestBlobSha) {
      checkpointTree.push({
        path: "manifest.enc",
        mode: "100644",
        type: "blob",
        sha: state.manifestBlobSha
      });
    }
    for (const blobId of [...mergedBlobs.keys()].sort()) {
      checkpointTree.push({
        path: blobRepoPath(blobId),
        mode: "100644",
        type: "blob",
        sha: mergedBlobs.get(blobId)!
      });
    }

    parentCommitSha = await commitTreeAndFastForward(
      checkpointTree,
      `Backup checkpoint (${uploadedCount}/${totalMissing} blobs)`
    );
    blobsSinceCheckpoint = 0;

    if (newFormatToPublish && !formatPinnedThisRun) {
      await onFormatPinned(await computeFormatFingerprint(newFormatToPublish));
      formatPinnedThisRun = true;
    }
  };

  // Upload missing blobs serially with adaptive pacing to respect GitHub secondary rate limits.
  for (const entry of entriesNeedingUpload) {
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
        if (uploadedCount > 0 && currentWriteDelayMs > 0) {
          await doSleep(currentWriteDelayMs);
        }
        const gitSha = await createGitBlob(request, token, owner, repo, blob.bytes, requestOpts);
        uploadedBlobShas.set(blob.blobId, gitSha);
        uploadedCount += 1;
        blobsSinceCheckpoint += 1;
        onProgress?.(`Uploading ${uploadedCount}/${totalMissing}…`);

        if (blobsSinceCheckpoint >= checkpointBatchSize && uploadedCount < totalMissing) {
          await commitCheckpoint();
        }
      }
    } finally {
      if (plain) plain.fill(0);
    }
  }

  // 6. Upload format.json (if non-empty repo without format.json yet), manifest.enc, & managed README.md
  onProgress?.("Committing to GitHub…");
  const finalFormatBlobSha = await ensureFormatBlobUploaded();

  const manifestEnc = await encryptManifest(keys, manifest);
  const manifestBlobSha = await createGitBlob(
    request,
    token,
    owner,
    repo,
    manifestEnc,
    requestOpts
  );

  let repoSizeKiB: number | undefined;
  try {
    const repoMetaRes = await githubRequest(request, token, "GET", repoPath, undefined, requestOpts);
    if (repoMetaRes.status === 200) {
      const sizeVal = (repoMetaRes.json as { size?: unknown })?.size;
      if (typeof sizeVal === "number" && Number.isFinite(sizeVal) && sizeVal >= 0) {
        repoSizeKiB = sizeVal;
      }
    }
  } catch {
    // Non-fatal: repository metadata is only used for README/settings display.
  }

  let shouldWriteManagedReadme = !existingReadmeEntry;
  if (existingReadmeEntry) {
    try {
      const existingReadmeBytes = await fetchGitBlobBytes(
        request,
        token,
        owner,
        repo,
        existingReadmeEntry.sha,
        requestOpts
      );
      shouldWriteManagedReadme = decoder
        .decode(existingReadmeBytes)
        .startsWith(MANAGED_README_MARKER);
    } catch {
      shouldWriteManagedReadme = false;
    }
  }

  let finalOtherEntries = state.otherEntries;
  let managedReadmeEntry: TreeEntry | null = null;
  if (shouldWriteManagedReadme) {
    const readmeText = buildBackupRepoReadme({
      owner,
      repo,
      branch,
      blobCount: requiredSet.size,
      updatedAtIso: manifest.createdAt,
      ...(repoSizeKiB !== undefined ? { repoSizeKiB } : {}),
      ...(latestRateLimit ? { rateLimit: latestRateLimit } : {})
    });
    const readmeBlobSha = await createGitBlob(
      request,
      token,
      owner,
      repo,
      encoder.encode(readmeText),
      requestOpts
    );
    finalOtherEntries = state.otherEntries.filter((e) => e.path.toLowerCase() !== "readme.md");
    managedReadmeEntry = {
      path: "README.md",
      mode: "100644",
      type: "blob",
      sha: readmeBlobSha
    };
  }

  // 7. Create fresh tree (omitting base_tree atomically prunes deleted blobs while keeping non-backup files)
  const treeEntries: TreeEntry[] = [
    ...finalOtherEntries,
    ...(managedReadmeEntry ? [managedReadmeEntry] : []),
    { path: "format.json", mode: "100644", type: "blob", sha: finalFormatBlobSha },
    { path: "manifest.enc", mode: "100644", type: "blob", sha: manifestBlobSha }
  ];

  const sortedActiveBlobIds = [...requiredSet].sort();
  for (const blobId of sortedActiveBlobIds) {
    const gitSha = uploadedBlobShas.get(blobId) ?? state.existingBlobs.get(blobId);
    if (!gitSha) {
      throw new Error(`Missing uploaded Git blob SHA for ${blobId}`);
    }
    treeEntries.push({
      path: blobRepoPath(blobId),
      mode: "100644",
      type: "blob",
      sha: gitSha
    });
  }

  // 8. Create commit & fast-forward branch ref (never force-push)
  const newCommitSha = await commitTreeAndFastForward(
    treeEntries,
    `Backup snapshot ${new Date().toISOString()}`
  );

  if (newFormatToPublish && !formatPinnedThisRun) {
    await onFormatPinned(await computeFormatFingerprint(newFormatToPublish));
  }

  return {
    status: "committed",
    commitSha: newCommitSha,
    addedBlobs: uploadedBlobShas.size,
    removedBlobs,
    totalFiles: entries.length,
    ...(repoSizeKiB !== undefined ? { repoSizeKiB } : {}),
    ...(latestRateLimit ? { rateLimit: latestRateLimit } : {})
  };
}
