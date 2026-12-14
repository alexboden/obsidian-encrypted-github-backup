import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  bytesToBase64,
  computeSnapshotTag,
  createNewVault,
  decryptFileBlobs,
  decryptManifest,
  encryptFileBlobs,
  encryptManifest,
  parseVaultFormat,
  planFileEntry,
  unlockVault,
  blobRepoPath,
  type VaultFormat,
  type VaultKeys,
  type VaultManifest
} from "@oegb/core";
import { createBackupServer, validateGitRemoteUrl, type BackupServer } from "../src/index.js";

const execFileAsync = promisify(execFile);
const FAST_KDF = { memoryKiB: 1024, iterations: 1, parallelism: 1 };
const enc = new TextEncoder();
const dec = new TextDecoder();

const tempDirs: string[] = [];
const runningServers: BackupServer[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (runningServers.length > 0) {
    await runningServers.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function uploadSnapshot(
  baseUrl: string,
  token: string,
  keys: VaultKeys,
  files: Array<{ path: string; content: string }>,
  format?: VaultFormat
) {
  const entries = [];
  const rawByPath = new Map<string, Uint8Array>();

  for (const f of files) {
    const bytes = enc.encode(f.content);
    rawByPath.set(f.path, bytes);
    entries.push(await planFileEntry(keys, f.path, bytes, 1700000000000));
  }

  const manifest: VaultManifest = {
    version: 1,
    createdAt: new Date().toISOString(),
    vaultName: "TestVault",
    files: entries
  };

  const snapshotTag = await computeSnapshotTag(keys, manifest);
  const requiredBlobIds = entries.flatMap((e) => e.blobs);

  const planRes = await fetch(`${baseUrl}/api/v1/backups/plan`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ snapshotTag, requiredBlobIds })
  });
  expect(planRes.status).toBe(200);
  const plan = (await planRes.json()) as
    | { status: "up_to_date"; lastCommitSha: string | null }
    | { status: "needs_upload"; sessionId: string; missingBlobIds: string[] };

  if (plan.status === "up_to_date") {
    return { status: "up_to_date" as const, uploadedCount: 0, lastCommitSha: plan.lastCommitSha };
  }

  const missingSet = new Set(plan.missingBlobIds);
  let uploadedCount = 0;

  for (const entry of entries) {
    const encrypted = await encryptFileBlobs(keys, entry, rawByPath.get(entry.path)!, missingSet);
    for (const blob of encrypted) {
      const putRes = await fetch(
        `${baseUrl}/api/v1/backups/${plan.sessionId}/blobs/${blob.blobId}`,
        {
          method: "PUT",
          headers: { Authorization: `Bearer ${token}` },
          body: blob.bytes
        }
      );
      expect(putRes.status).toBe(204);
      uploadedCount += 1;
    }
  }

  const manifestEnc = await encryptManifest(keys, manifest);
  const commitRes = await fetch(`${baseUrl}/api/v1/backups/${plan.sessionId}/commit`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      snapshotTag,
      activeBlobIds: requiredBlobIds,
      manifestBase64: bytesToBase64(manifestEnc),
      ...(format ? { format } : {})
    })
  });
  expect(commitRes.status).toBe(200);
  const commitJson = (await commitRes.json()) as {
    status: "committed";
    commitSha: string;
    addedBlobs: number;
    removedBlobs: number;
    totalBlobs: number;
  };
  return { ...commitJson, uploadedCount };
}

describe("@oegb/server integration", () => {
  it("runs full, no-op, incremental, and remote-recovery flows against a bare Git remote", async () => {
    const bareRemote = await makeTempDir("oegb-remote-");
    await execFileAsync("git", ["init", "--bare", "-b", "main", bareRemote]);

    const dataDir = await makeTempDir("oegb-data-");
    const token = "super-secret-api-token";

    const app = await createBackupServer({
      host: "127.0.0.1",
      port: 0,
      dataDir,
      apiToken: token,
      gitRemoteUrl: bareRemote,
      gitBranch: "main",
      gitAuthorName: "Vault Backup",
      gitAuthorEmail: "backup@localhost",
      maxBlobBytes: 10 * 1024 * 1024,
      maxSessionBytes: 100 * 1024 * 1024,
      maxConcurrentSessions: 8,
      sessionTtlMs: 60_000
    });
    runningServers.push(app);
    const { port } = await app.start();
    const baseUrl = `http://127.0.0.1:${port}`;

    // Auth check
    const unauth = await fetch(`${baseUrl}/api/v1/format`);
    expect(unauth.status).toBe(401);

    // Uninitialized repo returns 404 for format
    const initFormat = await fetch(`${baseUrl}/api/v1/format`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(initFormat.status).toBe(404);

    // 1. Initial backup with 2 notes
    const { format, keys } = await createNewVault("my-vault-passphrase", { kdf: FAST_KDF });
    const first = await uploadSnapshot(
      baseUrl,
      token,
      keys,
      [
        { path: "Secret/Diary.md", content: "Today I built an encrypted backup." },
        { path: "Finance/Budget.md", content: "Rent: 2000" }
      ],
      format
    );
    expect(first.status).toBe("committed");
    expect(first.uploadedCount).toBe(2);

    // Verify bare remote has no plaintext filenames or commit message leaks
    const { stdout: treeOut } = await execFileAsync("git", [
      "--git-dir",
      bareRemote,
      "ls-tree",
      "-r",
      "--name-only",
      "main"
    ]);
    expect(treeOut).toContain("format.json");
    expect(treeOut).toContain("manifest.enc");
    expect(treeOut).not.toContain("Diary");
    expect(treeOut).not.toContain("Finance");

    const { stdout: logOut } = await execFileAsync("git", [
      "--git-dir",
      bareRemote,
      "log",
      "-1",
      "--pretty=%s",
      "main"
    ]);
    expect(logOut.trim()).toMatch(/^backup: \d{4}-\d{2}-\d{2}T/);

    // 2. Identical backup is a no-op
    const second = await uploadSnapshot(baseUrl, token, keys, [
      { path: "Secret/Diary.md", content: "Today I built an encrypted backup." },
      { path: "Finance/Budget.md", content: "Rent: 2000" }
    ]);
    expect(second.status).toBe("up_to_date");

    // 3. Incremental backup: modify 1 note, delete 1 note -> only 1 blob uploaded & 2 old blobs pruned
    const third = await uploadSnapshot(baseUrl, token, keys, [
      { path: "Secret/Diary.md", content: "Updated diary entry!" }
    ]);
    expect(third.status).toBe("committed");
    if (third.status === "committed") {
      expect(third.uploadedCount).toBe(1);
      expect(third.addedBlobs).toBe(1);
      expect(third.removedBlobs).toBe(2);
      expect(third.totalBlobs).toBe(1);
    }

    // 4. Health endpoint returns minimal public info (no wildcard CORS, no blobCount/errors)
    const healthRes = await fetch(`${baseUrl}/api/v1/health`);
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get("access-control-allow-origin")).toBeNull();
    const health = (await healthRes.json()) as Record<string, unknown>;
    expect(health).toEqual({ ok: true, initialized: true });

    // Detailed status requires auth
    const statusRes = await fetch(`${baseUrl}/api/v1/status`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(statusRes.status).toBe(200);
    const status = (await statusRes.json()) as { ok: boolean; initialized: boolean; blobCount: number };
    expect(status.ok).toBe(true);
    expect(status.initialized).toBe(true);
    expect(status.blobCount).toBe(1);

    // 5. Simulate fresh container recovery by starting a second server on a fresh dataDir pointing at bareRemote
    const recoveryDir = await makeTempDir("oegb-recovery-");
    const recoveredServer = await createBackupServer({
      host: "127.0.0.1",
      port: 0,
      dataDir: recoveryDir,
      apiToken: token,
      gitRemoteUrl: bareRemote,
      gitBranch: "main",
      gitAuthorName: "Vault Backup",
      gitAuthorEmail: "backup@localhost",
      maxBlobBytes: 10 * 1024 * 1024,
      maxSessionBytes: 100 * 1024 * 1024,
      maxConcurrentSessions: 8,
      sessionTtlMs: 60_000
    });
    runningServers.push(recoveredServer);
    const { port: port2 } = await recoveredServer.start();

    const formatRes = await fetch(`http://127.0.0.1:${port2}/api/v1/format`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(formatRes.status).toBe(200);
    const fetchedFormat = parseVaultFormat(await formatRes.json());

    // Decrypt directly from the cloned repo on disk to confirm full round-trip integrity
    const restoredKeys = await unlockVault("my-vault-passphrase", fetchedFormat);
    const manifestBytes = await fs.readFile(path.join(recoveredServer.engine.repoDir, "manifest.enc"));
    const manifest = await decryptManifest(restoredKeys, manifestBytes);
    expect(manifest.files.length).toBe(1);
    expect(manifest.files[0]!.path).toBe("Secret/Diary.md");

    const blobBytes = await fs.readFile(
      path.join(recoveredServer.engine.repoDir, blobRepoPath(manifest.files[0]!.blobs[0]!))
    );
    const plain = await decryptFileBlobs(restoredKeys, manifest.files[0]!, [blobBytes]);
    expect(dec.decode(plain)).toBe("Updated diary entry!");

    // 6. Verify read-only encrypted repo API (commits + HEAD & historical time-travel + path validation)
    const commitsRes = await fetch(`http://127.0.0.1:${port2}/api/v1/repo/commits`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(commitsRes.status).toBe(200);
    const commitList = (await commitsRes.json()) as Array<{ sha: string; date: string; message: string }>;
    expect(commitList.length).toBe(2);

    // Path traversal / arbitrary file read must be rejected
    const badFileRes = await fetch(
      `http://127.0.0.1:${port2}/api/v1/repo/file?path=${encodeURIComponent("../state.json")}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    expect(badFileRes.status).toBe(400);

    // Time-travel read of the FIRST commit (which still had Finance/Budget.md!)
    const firstCommitSha = commitList[1]!.sha;
    const oldManifestRes = await fetch(
      `http://127.0.0.1:${port2}/api/v1/repo/file?path=manifest.enc&ref=${firstCommitSha}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    expect(oldManifestRes.status).toBe(200);
    const oldManifest = await decryptManifest(
      restoredKeys,
      new Uint8Array(await oldManifestRes.arrayBuffer())
    );
    expect(oldManifest.files.map((f) => f.path).sort()).toEqual([
      "Finance/Budget.md",
      "Secret/Diary.md"
    ]);

    // 7. Symlink refusal: replace manifest.enc in working tree with a symlink and verify API refuses to read it
    const manifestDiskPath = path.join(recoveredServer.engine.repoDir, "manifest.enc");
    await fs.rm(manifestDiskPath);
    await fs.symlink("/etc/hosts", manifestDiskPath);
    const symlinkRes = await fetch(
      `http://127.0.0.1:${port2}/api/v1/repo/file?path=manifest.enc`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    expect(symlinkRes.status).toBe(404);

    // 8. Remote URL validation rejects plaintext http:// and git remote-helper schemes
    expect(() => validateGitRemoteUrl("http://github.com/user/repo.git")).toThrow();
    expect(() => validateGitRemoteUrl("ext::sh -c id")).toThrow();
    expect(validateGitRemoteUrl("git@github.com:user/repo.git")).toBe("git@github.com:user/repo.git");
    expect(validateGitRemoteUrl("https://github.com/user/repo.git")).toBe(
      "https://github.com/user/repo.git"
    );
  });
});
