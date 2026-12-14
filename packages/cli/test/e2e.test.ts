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
  encryptFileBlobs,
  encryptManifest,
  planFileEntry,
  readRepoZip,
  type VaultManifest
} from "@oegb/core";
import { createBackupServer, type BackupServer } from "@oegb/server";
import { restoreLocalRepo, restoreLocalRepoToZip, verifyLocalRepo } from "../src/index.js";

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

describe("End-to-end backup, git push, clone, verify, and restore", () => {
  it("backs up plaintext files through server to bare git remote and restores byte-for-byte via CLI", async () => {
    const bareRemote = await makeTempDir("oegb-e2e-remote-");
    await execFileAsync("git", ["init", "--bare", "-b", "main", bareRemote]);

    const dataDir = await makeTempDir("oegb-e2e-data-");
    const token = "e2e-token";
    const passphrase = "e2e-strong-passphrase";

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

    const vaultFiles = new Map<string, Uint8Array>([
      ["Welcome.md", enc.encode("# Welcome\nLink to [[Projects/Plan]]")],
      ["Projects/Plan.md", enc.encode("Step 1: Encrypt\nStep 2: Push to Git")],
      ["Assets/pixel.bin", new Uint8Array([0, 1, 2, 3, 250, 251, 252, 253, 254, 255])]
    ]);

    const { format, keys } = await createNewVault(passphrase, { kdf: FAST_KDF });
    const entries = [];
    for (const [p, data] of vaultFiles) {
      entries.push(await planFileEntry(keys, p, data, 1700000000000));
    }

    const manifest: VaultManifest = {
      version: 1,
      createdAt: "2026-12-13T15:00:00.000Z",
      vaultName: "E2EVault",
      files: entries
    };

    const snapshotTag = await computeSnapshotTag(keys, manifest);
    const requiredBlobIds = entries.flatMap((e) => e.blobs);

    const planRes = await fetch(`${baseUrl}/api/v1/backups/plan`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ snapshotTag, requiredBlobIds })
    });
    const plan = (await planRes.json()) as {
      status: "needs_upload";
      sessionId: string;
      missingBlobIds: string[];
    };
    expect(plan.status).toBe("needs_upload");

    for (const entry of entries) {
      const blobs = await encryptFileBlobs(keys, entry, vaultFiles.get(entry.path)!);
      for (const blob of blobs) {
        const res = await fetch(`${baseUrl}/api/v1/backups/${plan.sessionId}/blobs/${blob.blobId}`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${token}` },
          body: blob.bytes
        });
        expect(res.status).toBe(204);
      }
    }

    const manifestEnc = await encryptManifest(keys, manifest);
    const commitRes = await fetch(`${baseUrl}/api/v1/backups/${plan.sessionId}/commit`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        snapshotTag,
        activeBlobIds: requiredBlobIds,
        manifestBase64: bytesToBase64(manifestEnc),
        format
      })
    });
    expect(commitRes.status).toBe(200);

    // Independently clone bare remote as a disaster-recovery simulation
    const clonedDir = await makeTempDir("oegb-e2e-clone-");
    await execFileAsync("git", ["clone", bareRemote, clonedDir]);

    // Verify with CLI
    const verified = await verifyLocalRepo(clonedDir, passphrase);
    expect(verified.verifiedFiles).toBe(3);

    // Restore to directory with CLI and compare byte-for-byte
    const restoredDir = await makeTempDir("oegb-e2e-restored-");
    const restored = await restoreLocalRepo(clonedDir, restoredDir, passphrase);
    expect(restored.restoredFiles).toBe(3);

    for (const [relPath, expectedBytes] of vaultFiles) {
      const actual = await fs.readFile(path.join(restoredDir, relPath));
      expect(new Uint8Array(actual)).toEqual(expectedBytes);
    }

    // Restore to ZIP with CLI and verify contents
    const zipOut = path.join(await makeTempDir("oegb-e2e-zip-"), "vault.zip");
    await restoreLocalRepoToZip(clonedDir, zipOut, passphrase);
    const zipFiles = readRepoZip(new Uint8Array(await fs.readFile(zipOut)));
    expect(dec.decode(zipFiles.get("Welcome.md")!)).toBe("# Welcome\nLink to [[Projects/Plan]]");
    expect(zipFiles.get("Assets/pixel.bin")).toEqual(vaultFiles.get("Assets/pixel.bin"));

    // Symlink escape protection: refuse to overwrite through a symlinked directory
    const outsideDir = await makeTempDir("oegb-outside-");
    const symlinkTargetDir = await makeTempDir("oegb-symlink-out-");
    await fs.symlink(outsideDir, path.join(symlinkTargetDir, "Projects"));
    await expect(restoreLocalRepo(clonedDir, symlinkTargetDir, passphrase)).rejects.toThrow(
      /symlink/i
    );
  });
});
