import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  base64ToBytes,
  blobRepoPath,
  bytesToBase64,
  decryptFileBlobs,
  decryptManifest,
  parseVaultFormat,
  unlockVault,
  type VaultKeys
} from "@oegb/core";
import {
  executeGithubBackup,
  fetchGithubHealth,
  parseGithubRepo,
  validateGithubBranch,
  type HttpRequestParams,
  type HttpRequester,
  type HttpResponse,
  type ScannedVaultFile
} from "../src/github-backend.js";
import { DEFAULT_SETTINGS, type PluginSettings } from "../src/settings-model.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function sha1Hex(input: Uint8Array | string): string {
  return createHash("sha1").update(input).digest("hex");
}

interface MockTreeItem {
  path: string;
  mode: string;
  type: "blob" | "tree" | "commit";
  sha: string;
}

class MockGithubServer {
  blobs = new Map<string, Uint8Array>();
  trees = new Map<string, MockTreeItem[]>();
  commits = new Map<string, { tree: string; parents: string[]; message: string }>();
  refs = new Map<string, string>();
  blobUploadCount = 0;
  commitCount = 0;
  forceRefConflictOnce = false;
  repoSizeKiB?: number;
  responseHeaders: Record<string, string> = {};
  onBlobPost?: (attemptIndex: number) => HttpResponse | null;
  private blobPostCalls = 0;

  seedFile(branch: string, path: string, content: Uint8Array): void {
    const blobSha = this.putBlob(content);
    const parentSha = this.refs.get(branch);
    const baseItems = parentSha
      ? [...(this.trees.get(this.commits.get(parentSha)!.tree) ?? [])].filter((e) => e.path !== path)
      : [];
    baseItems.push({ path, mode: "100644", type: "blob", sha: blobSha });
    const treeSha = this.putTree(baseItems);
    const commitSha = this.putCommit(treeSha, parentSha ? [parentSha] : [], "seed");
    this.refs.set(branch, commitSha);
  }

  private putBlob(bytes: Uint8Array): string {
    const sha = sha1Hex(bytes);
    this.blobs.set(sha, new Uint8Array(bytes));
    return sha;
  }

  private putTree(items: MockTreeItem[]): string {
    const canonical = JSON.stringify(items);
    const sha = sha1Hex(`tree:${canonical}`);
    this.trees.set(sha, items);
    return sha;
  }

  private putCommit(tree: string, parents: string[], message: string): string {
    const sha = sha1Hex(`commit:${tree}:${parents.join(",")}:${message}:${this.commits.size}`);
    this.commits.set(sha, { tree, parents, message });
    return sha;
  }

  getHeadTree(branch: string): Map<string, Uint8Array> {
    const head = this.refs.get(branch);
    if (!head) return new Map();
    const commit = this.commits.get(head)!;
    const items = this.trees.get(commit.tree) ?? [];
    const out = new Map<string, Uint8Array>();
    for (const item of items) {
      if (item.type === "blob") {
        out.set(item.path, this.blobs.get(item.sha)!);
      }
    }
    return out;
  }

  readonly requester: HttpRequester = async (params: HttpRequestParams): Promise<HttpResponse> => {
    const url = new URL(params.url);
    expect(url.origin).toBe("https://api.github.com");
    expect(params.headers?.Authorization).toBe("Bearer test-github-pat");

    const path = url.pathname;
    const bodyObj = typeof params.body === "string" ? JSON.parse(params.body) : undefined;
    const ok = (status: number, data: unknown): HttpResponse => ({
      status,
      headers: { ...this.responseHeaders },
      text: JSON.stringify(data),
      json: data
    });

    if (params.method === "GET" && path === "/repos/alice/vault-backup") {
      return ok(200, {
        full_name: "alice/vault-backup",
        default_branch: "main",
        permissions: { pull: true, push: true },
        ...(this.repoSizeKiB !== undefined ? { size: this.repoSizeKiB } : {})
      });
    }

    if (params.method === "GET" && path === "/repos/alice/vault-backup/commits") {
      if (this.refs.size === 0) {
        return ok(409, { message: "Git Repository is empty." });
      }
      return ok(200, [{ sha: [...this.refs.values()][0] }]);
    }

    const refMatch = /^\/repos\/alice\/vault-backup\/git\/ref\/heads\/(.+)$/.exec(path);
    if (params.method === "GET" && refMatch) {
      if (this.refs.size === 0) {
        return ok(409, { message: "Git Repository is empty." });
      }
      const branch = decodeURIComponent(refMatch[1]!);
      const sha = this.refs.get(branch);
      if (!sha) return ok(404, { message: "Not Found" });
      return ok(200, { ref: `refs/heads/${branch}`, object: { sha, type: "commit" } });
    }

    const commitGetMatch = /^\/repos\/alice\/vault-backup\/git\/commits\/([0-9a-f]{40})$/.exec(path);
    if (params.method === "GET" && commitGetMatch) {
      const c = this.commits.get(commitGetMatch[1]!);
      if (!c) return ok(404, { message: "Not Found" });
      return ok(200, { sha: commitGetMatch[1]!, tree: { sha: c.tree }, message: c.message });
    }

    const treeGetMatch = /^\/repos\/alice\/vault-backup\/git\/trees\/([0-9a-f]{40})$/.exec(path);
    if (params.method === "GET" && treeGetMatch) {
      const items = this.trees.get(treeGetMatch[1]!);
      if (!items) return ok(404, { message: "Not Found" });
      return ok(200, { sha: treeGetMatch[1]!, truncated: false, tree: items });
    }

    const blobGetMatch = /^\/repos\/alice\/vault-backup\/git\/blobs\/([0-9a-f]{40})$/.exec(path);
    if (params.method === "GET" && blobGetMatch) {
      const bytes = this.blobs.get(blobGetMatch[1]!);
      if (!bytes) return ok(404, { message: "Not Found" });
      // Wrap base64 with newlines like GitHub API does
      const b64 = bytesToBase64(bytes).replace(/.{1,60}/g, "$&\n");
      return ok(200, { sha: blobGetMatch[1]!, encoding: "base64", content: b64 });
    }

    if (params.method === "PUT" && path === "/repos/alice/vault-backup/contents/format.json") {
      const bytes = base64ToBytes(bodyObj.content as string);
      const branch = bodyObj.branch as string;
      const blobSha = this.putBlob(bytes);
      const treeSha = this.putTree([{ path: "format.json", mode: "100644", type: "blob", sha: blobSha }]);
      const commitSha = this.putCommit(treeSha, [], bodyObj.message as string);
      this.refs.set(branch, commitSha);
      this.commitCount += 1;
      return ok(201, { content: { sha: blobSha }, commit: { sha: commitSha } });
    }

    if (params.method === "POST" && path === "/repos/alice/vault-backup/git/blobs") {
      this.blobPostCalls += 1;
      const intercept = this.onBlobPost?.(this.blobPostCalls);
      if (intercept) {
        return intercept;
      }
      const bytes = base64ToBytes(bodyObj.content as string);
      const sha = this.putBlob(bytes);
      this.blobUploadCount += 1;
      return ok(201, { sha });
    }

    if (params.method === "POST" && path === "/repos/alice/vault-backup/git/trees") {
      const items = bodyObj.tree as MockTreeItem[];
      const sha = this.putTree(items);
      return ok(201, { sha });
    }

    if (params.method === "POST" && path === "/repos/alice/vault-backup/git/commits") {
      const sha = this.putCommit(
        bodyObj.tree as string,
        bodyObj.parents as string[],
        bodyObj.message as string
      );
      this.commitCount += 1;
      return ok(201, { sha });
    }

    const refPatchMatch = /^\/repos\/alice\/vault-backup\/git\/refs\/heads\/(.+)$/.exec(path);
    if (params.method === "PATCH" && refPatchMatch) {
      expect(bodyObj.force).toBe(false);
      if (this.forceRefConflictOnce) {
        this.forceRefConflictOnce = false;
        return ok(422, { message: "Update is not a fast forward" });
      }
      const branch = decodeURIComponent(refPatchMatch[1]!);
      this.refs.set(branch, bodyObj.sha as string);
      return ok(200, { ref: `refs/heads/${branch}`, object: { sha: bodyObj.sha } });
    }

    throw new Error(`Unexpected mock request: ${params.method} ${params.url}`);
  };
}

function makeFiles(records: Record<string, { content: string; mtime: number }>): ScannedVaultFile[] {
  return Object.entries(records)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([path, rec]) => ({
      path,
      mtime: rec.mtime,
      async readBytes() {
        return encoder.encode(rec.content);
      }
    }));
}

function baseSettings(overrides: Partial<PluginSettings> = {}): PluginSettings {
  return {
    ...DEFAULT_SETTINGS,
    githubRepo: "alice/vault-backup",
    githubBranch: "main",
    githubToken: "test-github-pat",
    passphrase: "correct horse battery staple!",
    ...overrides
  };
}

describe("Direct GitHub serverless backend", () => {
  it("validates repository and branch inputs strictly", () => {
    expect(parseGithubRepo("alice/vault-backup")).toEqual({ owner: "alice", repo: "vault-backup" });
    expect(parseGithubRepo("https://github.com/alice/vault-backup.git")).toEqual({
      owner: "alice",
      repo: "vault-backup"
    });
    expect(() => parseGithubRepo("http://github.com/alice/vault-backup")).toThrow();
    expect(() => parseGithubRepo("https://evil.example/alice/vault-backup")).toThrow();
    expect(() => parseGithubRepo("../escape")).toThrow();

    expect(validateGithubBranch("main")).toBe("main");
    expect(validateGithubBranch("backups/daily")).toBe("backups/daily");
    expect(() => validateGithubBranch("../main")).toThrow();
    expect(() => validateGithubBranch("bad branch")).toThrow();
  });

  it("bootstraps an empty GitHub repo, skips no-op backups, handles incremental add/modify/prune, and decrypts byte-for-byte", async () => {
    const gh = new MockGithubServer();
    let pinned = "";
    let cachedKeys: VaultKeys | null = null;
    const settings = baseSettings();

    // Health check on empty repo
    const initialHealth = await fetchGithubHealth(settings, gh.requester);
    expect(initialHealth).toEqual({
      ok: true,
      initialized: false,
      lastCommitSha: null,
      blobCount: 0
    });

    // 1. Initial backup on empty repo
    const filesV1 = makeFiles({
      "Notes/welcome.md": { content: "# Welcome\nSecret journal entry.", mtime: 1000 },
      "Notes/todo.md": { content: "- buy milk\n- encrypt vault", mtime: 2000 }
    });
    const res1 = await executeGithubBackup({
      settings,
      vaultName: "Journal",
      scanned: filesV1,
      cachedKeys,
      onKeysResolved: (k) => {
        cachedKeys = k;
      },
      onFormatPinned: async (fp) => {
        pinned = fp;
      },
      request: gh.requester
    });

    expect(res1.status).toBe("committed");
    expect(res1.addedBlobs).toBe(2);
    expect(res1.removedBlobs).toBe(0);
    expect(res1.totalFiles).toBe(2);
    expect(pinned).toMatch(/^[0-9a-f]{64}$/);

    // Health check after init
    const initializedHealth = await fetchGithubHealth(settings, gh.requester);
    expect(initializedHealth.initialized).toBe(true);
    expect(initializedHealth.blobCount).toBe(2);

    // 2. Second identical backup is a clean no-op
    const uploadsBeforeNoop = gh.blobUploadCount;
    const commitsBeforeNoop = gh.commitCount;
    const settingsWithPin = baseSettings({ pinnedFormatSha256: pinned });
    const res2 = await executeGithubBackup({
      settings: settingsWithPin,
      vaultName: "Journal",
      scanned: filesV1,
      cachedKeys,
      onKeysResolved: (k) => {
        cachedKeys = k;
      },
      onFormatPinned: async (fp) => {
        pinned = fp;
      },
      request: gh.requester
    });

    expect(res2.status).toBe("up_to_date");
    expect(gh.blobUploadCount).toBe(uploadsBeforeNoop);
    expect(gh.commitCount).toBe(commitsBeforeNoop);

    // 3. Incremental backup: modify 1 file, add 1 file, delete 1 file
    const uploadsBeforeInc = gh.blobUploadCount;
    const filesV2 = makeFiles({
      "Notes/welcome.md": { content: "# Welcome\nSecret journal entry.", mtime: 1000 }, // unchanged
      "Notes/todo.md": { content: "- buy milk\n- encrypt vault\n- ship 0.2.0", mtime: 3000 }, // modified
      "Notes/new.md": { content: "Brand new note", mtime: 4000 } // added
    });
    // Also delete one on a subsequent step by dropping todo.md in V3
    const res3 = await executeGithubBackup({
      settings: settingsWithPin,
      vaultName: "Journal",
      scanned: filesV2,
      cachedKeys,
      onKeysResolved: (k) => {
        cachedKeys = k;
      },
      onFormatPinned: async () => {},
      request: gh.requester
    });

    expect(res3.status).toBe("committed");
    expect(res3.addedBlobs).toBe(2); // modified todo.md + new.md
    expect(res3.removedBlobs).toBe(1); // old todo.md pruned
    expect(gh.blobUploadCount).toBe(uploadsBeforeInc + 4); // 2 blobs + 1 manifest.enc + 1 managed README.md

    // Decrypt the resulting GitHub tree from scratch with passphrase only!
    const treeFiles = gh.getHeadTree("main");
    const formatBytes = treeFiles.get("format.json")!;
    const manifestBytes = treeFiles.get("manifest.enc")!;
    const format = parseVaultFormat(JSON.parse(decoder.decode(formatBytes)));
    const unlocked = await unlockVault(settings.passphrase, format);
    const manifest = await decryptManifest(unlocked, manifestBytes);

    expect(manifest.files.map((f) => f.path)).toEqual([
      "Notes/new.md",
      "Notes/todo.md",
      "Notes/welcome.md"
    ]);
    // Verify deleted blob was actually pruned from the Git tree
    const blobPathsInTree = [...treeFiles.keys()].filter((p) => p.startsWith("blobs/"));
    expect(blobPathsInTree.length).toBe(3);

    for (const entry of manifest.files) {
      const chunks = entry.blobs.map((id) => treeFiles.get(blobRepoPath(id))!);
      const decrypted = await decryptFileBlobs(unlocked, entry, chunks);
      const text = decoder.decode(decrypted);
      if (entry.path === "Notes/new.md") expect(text).toBe("Brand new note");
      if (entry.path === "Notes/welcome.md") expect(text).toBe("# Welcome\nSecret journal entry.");
      if (entry.path === "Notes/todo.md") expect(text).toContain("ship 0.2.0");
    }
  });

  it("preserves non-backup files (README.md), enforces format pinning, and surfaces non-fast-forward conflicts", async () => {
    const gh = new MockGithubServer();
    gh.seedFile("main", "README.md", encoder.encode("# My Backup Repo\n"));

    let pinned = "";
    const settings = baseSettings();
    const files = makeFiles({
      "hello.md": { content: "hello world", mtime: 1000 }
    });

    const res = await executeGithubBackup({
      settings,
      vaultName: "Vault",
      scanned: files,
      cachedKeys: null,
      onKeysResolved: () => {},
      onFormatPinned: async (fp) => {
        pinned = fp;
      },
      request: gh.requester
    });
    expect(res.status).toBe("committed");

    const tree = gh.getHeadTree("main");
    expect(decoder.decode(tree.get("README.md")!)).toBe("# My Backup Repo\n");

    // Format pinning rejects a mismatched pin
    await expect(
      executeGithubBackup({
        settings: baseSettings({ pinnedFormatSha256: "0".repeat(64) }),
        vaultName: "Vault",
        scanned: files,
        cachedKeys: null,
        onKeysResolved: () => {},
        onFormatPinned: async () => {},
        request: gh.requester
      })
    ).rejects.toThrow(/different format\.json than previously pinned/);

    // Non-fast-forward 422 conflict surfaces clearly
    gh.forceRefConflictOnce = true;
    await expect(
      executeGithubBackup({
        settings: baseSettings({ pinnedFormatSha256: pinned }),
        vaultName: "Vault",
        scanned: makeFiles({ "hello.md": { content: "updated", mtime: 2000 } }),
        cachedKeys: null,
        onKeysResolved: () => {},
        onFormatPinned: async () => {},
        request: gh.requester
      })
    ).rejects.toThrow(/updated by another backup/);
  });

  it("honors GitHub Retry-After and secondary rate-limit 403 responses with adaptive write pacing", async () => {
    const gh = new MockGithubServer();
    const sleeps: number[] = [];
    const progress: string[] = [];

    // Trigger Retry-After 45s on 2nd blob POST, and a secondary rate-limit 403 (no Retry-After) on 4th
    gh.onBlobPost = (callNum) => {
      if (callNum === 2) {
        return {
          status: 403,
          headers: { "retry-after": "45" },
          text: JSON.stringify({ message: "You have exceeded a secondary rate limit." }),
          json: { message: "You have exceeded a secondary rate limit." }
        };
      }
      if (callNum === 4) {
        return {
          status: 403,
          headers: {},
          text: JSON.stringify({ message: "You have exceeded a secondary rate limit." }),
          json: { message: "You have exceeded a secondary rate limit." }
        };
      }
      return null;
    };

    const files = makeFiles({
      "a.md": { content: "alpha", mtime: 1000 },
      "b.md": { content: "beta", mtime: 2000 },
      "c.md": { content: "gamma", mtime: 3000 }
    });

    const res = await executeGithubBackup({
      settings: baseSettings(),
      vaultName: "RateLimitedVault",
      scanned: files,
      cachedKeys: null,
      onKeysResolved: () => {},
      onFormatPinned: async () => {},
      onProgress: (m) => progress.push(m),
      request: gh.requester,
      writeDelayMs: 0,
      sleepFn: async (ms) => {
        sleeps.push(ms);
      }
    });

    expect(res.status).toBe("committed");
    expect(res.addedBlobs).toBe(3);
    expect(sleeps).toContain(45_000);
    expect(sleeps).toContain(60_000);
    // Adaptive pacing kicked in after rate limit (1200ms between subsequent blob uploads)
    expect(sleeps).toContain(1_200);
    expect(progress).toContain("Rate limited — waiting 45s…");
    expect(progress).toContain("Rate limited — waiting 60s…");
  });

  it("checkpoints large uploads in batches and resumes from saved blobs after an interruption", async () => {
    const gh = new MockGithubServer();
    let pinned = "";
    let cachedKeys: VaultKeys | null = null;
    const settings = baseSettings();

    const files = makeFiles({
      "1.md": { content: "one", mtime: 1000 },
      "2.md": { content: "two", mtime: 2000 },
      "3.md": { content: "three", mtime: 3000 },
      "4.md": { content: "four", mtime: 4000 },
      "5.md": { content: "five", mtime: 5000 }
    });

    // Fail permanently on the 4th blob upload (after checkpoint batch of 2 has already committed blobs 1 & 2)
    gh.onBlobPost = (callNum) => {
      if (callNum === 4) {
        return {
          status: 500,
          headers: {},
          text: JSON.stringify({ message: "Simulated outage" }),
          json: { message: "Simulated outage" }
        };
      }
      return null;
    };

    await expect(
      executeGithubBackup({
        settings,
        vaultName: "ResumableVault",
        scanned: files,
        cachedKeys,
        onKeysResolved: (k) => {
          cachedKeys = k;
        },
        onFormatPinned: async (fp) => {
          pinned = fp;
        },
        request: gh.requester,
        checkpointBatchSize: 2,
        writeDelayMs: 0,
        sleepFn: async () => {}
      })
    ).rejects.toThrow(/Simulated outage/);

    // Checkpoint saved blobs 1 & 2 to the branch tree, and manifest.enc is not written yet
    const midTree = gh.getHeadTree("main");
    const checkpointBlobs = [...midTree.keys()].filter((p) => p.startsWith("blobs/"));
    expect(checkpointBlobs.length).toBe(2);
    expect(midTree.has("format.json")).toBe(true);
    expect(midTree.has("manifest.enc")).toBe(false);
    expect(pinned).toMatch(/^[0-9a-f]{64}$/);

    // Resume backup: only the 3 remaining blobs should be uploaded (not all 5)
    gh.onBlobPost = undefined;
    const uploadsBeforeResume = gh.blobUploadCount;
    const resumed = await executeGithubBackup({
      settings: baseSettings({ pinnedFormatSha256: pinned }),
      vaultName: "ResumableVault",
      scanned: files,
      cachedKeys,
      onKeysResolved: (k) => {
        cachedKeys = k;
      },
      onFormatPinned: async () => {},
      request: gh.requester,
      checkpointBatchSize: 2,
      writeDelayMs: 0,
      sleepFn: async () => {}
    });

    expect(resumed.status).toBe("committed");
    expect(resumed.addedBlobs).toBe(3);
    // 3 missing blobs + 1 manifest.enc + 1 managed README.md
    expect(gh.blobUploadCount).toBe(uploadsBeforeResume + 5);

    // Final tree decrypts all 5 files cleanly
    const finalTree = gh.getHeadTree("main");
    const format = parseVaultFormat(JSON.parse(decoder.decode(finalTree.get("format.json")!)));
    const unlocked = await unlockVault(settings.passphrase, format);
    const manifest = await decryptManifest(unlocked, finalTree.get("manifest.enc")!);
    expect(manifest.files.map((f) => f.path)).toEqual(["1.md", "2.md", "3.md", "4.md", "5.md"]);
  });

  it("reports GitHub API rate-limit quota and repository size from health checks and backups", async () => {
    const gh = new MockGithubServer();
    gh.repoSizeKiB = 14_500;
    gh.responseHeaders = {
      "x-ratelimit-limit": "5000",
      "x-ratelimit-remaining": "4958",
      "x-ratelimit-used": "42",
      "x-ratelimit-reset": "1800000000"
    };

    const health = await fetchGithubHealth(baseSettings(), gh.requester);
    expect(health.repoSizeKiB).toBe(14_500);
    expect(health.rateLimit).toEqual({
      limit: 5000,
      used: 42,
      remaining: 4958,
      resetAt: 1_800_000_000_000
    });

    gh.responseHeaders = {
      "x-ratelimit-limit": "5000",
      "x-ratelimit-remaining": "4950",
      "x-ratelimit-used": "50",
      "x-ratelimit-reset": "1800000000"
    };

    const res = await executeGithubBackup({
      settings: baseSettings(),
      vaultName: "QuotaVault",
      scanned: makeFiles({ "secret-diary.md": { content: "hi", mtime: 1000 } }),
      cachedKeys: null,
      onKeysResolved: () => {},
      onFormatPinned: async () => {},
      request: gh.requester,
      writeDelayMs: 0,
      sleepFn: async () => {}
    });
    expect(res.repoSizeKiB).toBe(14_500);
    expect(res.rateLimit).toEqual({
      limit: 5000,
      used: 50,
      remaining: 4950,
      resetAt: 1_800_000_000_000
    });

    const headTree = gh.getHeadTree("main");
    const readmeBytes = headTree.get("README.md");
    expect(readmeBytes).toBeDefined();
    const readme = decoder.decode(readmeBytes!);
    expect(readme).toContain("<!-- oegb:managed-readme -->");
    expect(readme).toContain("https://obsidian-backup.alexboden.ca");
    expect(readme).toContain("https://github.com/alexboden/obsidian-encrypted-github-backup-cli");
    expect(readme).toContain("https://community.obsidian.md/plugins/encrypted-github-backup");
    expect(readme).toContain("alice/vault-backup");
    expect(readme).toContain("14.2 MB");
    expect(readme).toContain("░");
    expect(readme).not.toContain("GitHub API quota");
    // Privacy invariant: never leak vault name, note filenames, or passphrase into plaintext README
    expect(readme).not.toContain("QuotaVault");
    expect(readme).not.toContain("secret-diary.md");
    expect(readme).not.toContain("correct horse battery staple!");
  });
});
