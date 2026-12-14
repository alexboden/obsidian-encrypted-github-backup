import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { blobRepoPath, isValidBlobId, parseVaultFormat, type VaultFormat } from "@oegb/core";
import type { ServerConfig } from "./config.js";

const execFileAsync = promisify(execFile);

const LOCAL_GIT_TIMEOUT_MS = 30_000;
const NETWORK_GIT_TIMEOUT_MS = 120_000;

export interface BackupState {
  lastSnapshotTag: string | null;
  lastCommitSha: string | null;
  lastBackupAt: string | null;
  lastError: string | null;
  blobCount: number;
}

export interface CommitSummary {
  sha: string;
  date: string;
  message: string;
}

const SAFE_REPO_FILE_REGEX =
  /^(?:format\.json|manifest\.enc|blobs\/[0-9a-f]{2}\/[0-9a-f]{64}(?:\.p[0-9]{1,6})?\.enc)$/;
const SAFE_GIT_REF_REGEX = /^(?:HEAD|[0-9a-f]{7,40})$/;

export function isSafeRepoFilePath(repoPath: string): boolean {
  return SAFE_REPO_FILE_REGEX.test(repoPath);
}

export function isSafeGitRef(ref: string): boolean {
  return SAFE_GIT_REF_REGEX.test(ref);
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export interface CommitResult {
  commitSha: string;
  addedBlobs: number;
  removedBlobs: number;
  totalBlobs: number;
  timestamp: string;
}

class AsyncMutex {
  private queue: Promise<void> = Promise.resolve();

  async run<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prev = this.queue;
    this.queue = prev.then(() => next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async waitForIdle(): Promise<void> {
    await this.queue;
  }
}

export class GitBackupEngine {
  readonly repoDir: string;
  readonly stagingRoot: string;
  readonly statePath: string;
  readonly sshDir: string;
  private tmpSshDir?: string;
  private resolvedSshKeyPath?: string;
  private resolvedKnownHostsPath?: string;
  private readonly mutex = new AsyncMutex();
  private state: BackupState = {
    lastSnapshotTag: null,
    lastCommitSha: null,
    lastBackupAt: null,
    lastError: null,
    blobCount: 0
  };

  constructor(private readonly config: ServerConfig) {
    this.repoDir = path.join(config.dataDir, "repo");
    this.stagingRoot = path.join(config.dataDir, "staging");
    this.statePath = path.join(config.dataDir, "state.json");
    this.sshDir = path.join(config.dataDir, ".ssh");
  }

  private async prepareSsh(): Promise<void> {
    if (!this.config.gitSshKeyPath) return;

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "oegb-ssh-"));
    this.tmpSshDir = tmpDir;
    try {
      await fs.chmod(tmpDir, 0o700).catch(() => {});

      const keyBytes = await fs.readFile(this.config.gitSshKeyPath);
      const localKeyPath = path.join(tmpDir, "deploy_key");
      await fs.writeFile(localKeyPath, keyBytes, { flag: "wx", mode: 0o600 });
      await fs.chmod(localKeyPath, 0o600);
      this.resolvedSshKeyPath = localKeyPath;

      if (this.config.gitSshKnownHostsPath) {
        this.resolvedKnownHostsPath = this.config.gitSshKnownHostsPath;
      } else {
        await fs.mkdir(this.sshDir, { recursive: true, mode: 0o700 });
        await fs.chmod(this.sshDir, 0o700).catch(() => {});
        this.resolvedKnownHostsPath = path.join(this.sshDir, "known_hosts");
      }
    } catch (err) {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      this.tmpSshDir = undefined;
      this.resolvedSshKeyPath = undefined;
      throw err;
    }
  }

  private buildGitEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: this.config.gitAuthorName,
      GIT_AUTHOR_EMAIL: this.config.gitAuthorEmail,
      GIT_COMMITTER_NAME: this.config.gitAuthorName,
      GIT_COMMITTER_EMAIL: this.config.gitAuthorEmail
    };

    delete env.API_TOKEN;
    delete env.API_TOKEN_FILE;
    delete env.GIT_HTTP_TOKEN;
    delete env.GIT_HTTP_TOKEN_FILE;

    const sshKey = this.resolvedSshKeyPath ?? this.config.gitSshKeyPath;
    if (sshKey) {
      const knownHosts = this.resolvedKnownHostsPath ?? this.config.gitSshKnownHostsPath;
      const knownHostsOpt = this.config.gitSshKnownHostsPath
        ? `-o UserKnownHostsFile=${shellSingleQuote(this.config.gitSshKnownHostsPath)} -o StrictHostKeyChecking=yes`
        : `-o UserKnownHostsFile=${shellSingleQuote(knownHosts ?? "/dev/null")} -o StrictHostKeyChecking=accept-new`;
      env.GIT_SSH_COMMAND = [
        "ssh",
        "-F /dev/null",
        `-i ${shellSingleQuote(sshKey)}`,
        "-o IdentitiesOnly=yes",
        "-o BatchMode=yes",
        "-o ConnectTimeout=15",
        "-o ServerAliveInterval=15",
        "-o ServerAliveCountMax=3",
        knownHostsOpt
      ].join(" ");
    }

    // Disable symlinks/hooks on untrusted remotes and cap pack memory inside small containers.
    const gitConfigs: Array<[string, string]> = [
      ["core.symlinks", "false"],
      ["core.hooksPath", "/dev/null"],
      ["pack.threads", "1"],
      ["pack.windowMemory", "64m"]
    ];

    if (this.config.gitHttpToken && this.config.gitRemoteUrl?.startsWith("https://")) {
      const origin = new URL(this.config.gitRemoteUrl).origin;
      const basic = Buffer.from(`x-access-token:${this.config.gitHttpToken}`).toString("base64");
      gitConfigs.push([`http.${origin}/.extraheader`, `Authorization: Basic ${basic}`]);
    }

    env.GIT_CONFIG_COUNT = String(gitConfigs.length);
    for (let i = 0; i < gitConfigs.length; i++) {
      env[`GIT_CONFIG_KEY_${i}`] = gitConfigs[i]![0];
      env[`GIT_CONFIG_VALUE_${i}`] = gitConfigs[i]![1];
    }

    return env;
  }

  private async runGit(
    args: string[],
    cwd = this.repoDir,
    timeout = LOCAL_GIT_TIMEOUT_MS
  ): Promise<string> {
    const { stdout } = await execFileAsync("git", args, {
      cwd,
      env: this.buildGitEnv(),
      timeout,
      maxBuffer: 10 * 1024 * 1024
    });
    return stdout.trim();
  }

  private async runGitBinary(
    args: string[],
    cwd = this.repoDir,
    timeout = LOCAL_GIT_TIMEOUT_MS
  ): Promise<Buffer> {
    const maxBuffer = Math.max(this.config.maxBlobBytes, 24 * 1024 * 1024) + 1024 * 1024;
    const { stdout } = await execFileAsync("git", args, {
      cwd,
      env: this.buildGitEnv(),
      encoding: "buffer",
      timeout,
      maxBuffer
    });
    return stdout;
  }

  private async atomicWriteFile(destPath: string, data: string | Uint8Array): Promise<void> {
    const tmp = `${destPath}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    try {
      await fs.writeFile(tmp, data);
      await fs.rename(tmp, destPath);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }

  private async readRegularFile(fullPath: string): Promise<Buffer | null> {
    try {
      const stat = await fs.lstat(fullPath);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        return null;
      }
      const [realRepo, realTarget] = await Promise.all([
        fs.realpath(this.repoDir),
        fs.realpath(fullPath)
      ]);
      const prefix = realRepo.endsWith(path.sep) ? realRepo : `${realRepo}${path.sep}`;
      if (!realTarget.startsWith(prefix)) {
        return null;
      }
      return await fs.readFile(realTarget);
    } catch {
      return null;
    }
  }

  async init(): Promise<void> {
    await fs.mkdir(this.config.dataDir, { recursive: true });
    await fs.rm(this.stagingRoot, { recursive: true, force: true });
    await fs.mkdir(this.stagingRoot, { recursive: true });
    await this.prepareSsh();

    try {
      await this.initRepoAndState();
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  private async initRepoAndState(): Promise<void> {
    await this.loadState();

    const gitDirExists = await this.pathExists(path.join(this.repoDir, ".git"));
    if (!gitDirExists) {
      await fs.mkdir(this.repoDir, { recursive: true });
      let cloned = false;

      if (this.config.gitRemoteUrl) {
        try {
          await this.runGit(
            [
              "clone",
              "--branch",
              this.config.gitBranch,
              "--single-branch",
              "--",
              this.config.gitRemoteUrl,
              "."
            ],
            this.repoDir,
            NETWORK_GIT_TIMEOUT_MS
          );
          cloned = true;
        } catch {
          await fs.rm(this.repoDir, { recursive: true, force: true });
          await fs.mkdir(this.repoDir, { recursive: true });
        }
      }

      if (!cloned) {
        await this.runGit(["init", "-b", this.config.gitBranch]);
        if (this.config.gitRemoteUrl) {
          await this.runGit(["remote", "add", "--", "origin", this.config.gitRemoteUrl]);
        }
      }
    } else if (this.config.gitRemoteUrl) {
      try {
        const currentUrl = await this.runGit(["remote", "get-url", "origin"]);
        if (currentUrl !== this.config.gitRemoteUrl) {
          await this.runGit(["remote", "set-url", "--", "origin", this.config.gitRemoteUrl]);
        }
      } catch {
        await this.runGit(["remote", "add", "--", "origin", this.config.gitRemoteUrl]);
      }

      try {
        await this.runGit(["fetch", "origin", "--", this.config.gitBranch], this.repoDir, NETWORK_GIT_TIMEOUT_MS);
        const headExists = await this.hasCommits();
        if (headExists) {
          await this.runGit(["merge", "--ff-only", `origin/${this.config.gitBranch}`]);
        } else {
          await this.runGit([
            "checkout",
            "-B",
            this.config.gitBranch,
            `origin/${this.config.gitBranch}`
          ]);
        }
      } catch {
        // Ignore if remote branch doesn't exist yet or is temporarily unreachable on boot
      }
    }

    await this.refreshStatsFromDisk();
  }

  async waitForIdle(): Promise<void> {
    await this.mutex.waitForIdle();
  }

  async close(): Promise<void> {
    await this.mutex.waitForIdle();
    if (this.tmpSshDir) {
      await fs.rm(this.tmpSshDir, { recursive: true, force: true }).catch(() => {});
      this.tmpSshDir = undefined;
      this.resolvedSshKeyPath = undefined;
    }
  }

  private async hasCommits(): Promise<boolean> {
    try {
      await this.runGit(["rev-parse", "--verify", "HEAD"]);
      return true;
    } catch {
      return false;
    }
  }

  private async pathExists(p: string): Promise<boolean> {
    try {
      await fs.access(p);
      return true;
    } catch {
      return false;
    }
  }

  private async loadState(): Promise<void> {
    try {
      const raw = await fs.readFile(this.statePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<BackupState>;
      this.state = {
        lastSnapshotTag: parsed.lastSnapshotTag ?? null,
        lastCommitSha: parsed.lastCommitSha ?? null,
        lastBackupAt: parsed.lastBackupAt ?? null,
        lastError: parsed.lastError ?? null,
        blobCount: parsed.blobCount ?? 0
      };
    } catch {
      // Fresh state
    }
  }

  private async saveState(): Promise<void> {
    await this.atomicWriteFile(this.statePath, JSON.stringify(this.state, null, 2));
  }

  private async listExistingBlobIds(): Promise<Set<string>> {
    const blobsDir = path.join(this.repoDir, "blobs");
    const ids = new Set<string>();
    try {
      const dirStat = await fs.lstat(blobsDir);
      if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
        return ids;
      }
    } catch {
      return ids;
    }

    const prefixes = await fs.readdir(blobsDir, { withFileTypes: true });
    for (const prefixDir of prefixes) {
      if (!prefixDir.isDirectory() || prefixDir.isSymbolicLink()) continue;
      const entries = await fs.readdir(path.join(blobsDir, prefixDir.name), {
        withFileTypes: true
      });
      for (const entry of entries) {
        if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.endsWith(".enc")) continue;
        const id = entry.name.slice(0, -4);
        if (isValidBlobId(id)) {
          ids.add(id);
        }
      }
    }
    return ids;
  }

  private async refreshStatsFromDisk(): Promise<void> {
    const existing = await this.listExistingBlobIds();
    this.state.blobCount = existing.size;
    if (await this.hasCommits()) {
      this.state.lastCommitSha = await this.runGit(["rev-parse", "HEAD"]);
    }
    await this.saveState();
  }

  async getFormat(): Promise<VaultFormat | null> {
    return this.mutex.run(async () => {
      const formatPath = path.join(this.repoDir, "format.json");
      const raw = await this.readRegularFile(formatPath);
      if (!raw) return null;
      return parseVaultFormat(JSON.parse(raw.toString("utf8")));
    });
  }

  async listCommits(limit = 25): Promise<CommitSummary[]> {
    return this.mutex.run(async () => {
      if (!(await this.hasCommits())) {
        return [];
      }
      const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
      const out = await this.runGit(["log", "-n", String(safeLimit), "--format=%H%x1f%aI%x1f%s"]);
      if (!out) return [];
      return out.split("\n").map((line) => {
        const [sha = "", date = "", message = ""] = line.split("\x1f");
        return { sha, date, message };
      });
    });
  }

  async readRepoFile(repoPath: string, ref?: string): Promise<Buffer | null> {
    if (!isSafeRepoFilePath(repoPath)) {
      throw new Error(`Invalid repository file path: ${repoPath}`);
    }
    const cleanRef = ref?.trim();
    if (cleanRef && !isSafeGitRef(cleanRef)) {
      throw new Error(`Invalid git ref: ${cleanRef}`);
    }

    return this.mutex.run(async () => {
      if (!cleanRef || cleanRef === "HEAD") {
        return this.readRegularFile(path.join(this.repoDir, repoPath));
      }

      // Verify the historical git tree entry is a regular file blob (not a 120000 symlink or tree).
      let treeLine: string;
      try {
        treeLine = await this.runGit(["ls-tree", "--", cleanRef, repoPath]);
      } catch {
        return null;
      }
      const match = treeLine.match(/^(100644|100755) blob ([0-9a-f]{40})\t/);
      if (!match) {
        return null;
      }
      const objectSha = match[2]!;
      return await this.runGitBinary(["cat-file", "blob", objectSha]);
    });
  }

  async getPublicHealth(): Promise<{ ok: boolean; initialized: boolean }> {
    const initialized = (await this.readRegularFile(path.join(this.repoDir, "format.json"))) !== null;
    return {
      ok: this.state.lastError === null,
      initialized
    };
  }

  async getDetailedStatus(): Promise<{
    ok: boolean;
    initialized: boolean;
    lastBackupAt: string | null;
    lastCommitSha: string | null;
    lastError: string | null;
    blobCount: number;
  }> {
    const initialized = (await this.readRegularFile(path.join(this.repoDir, "format.json"))) !== null;
    return {
      ok: this.state.lastError === null,
      initialized,
      lastBackupAt: this.state.lastBackupAt,
      lastCommitSha: this.state.lastCommitSha,
      lastError: this.state.lastError,
      blobCount: this.state.blobCount
    };
  }

  async planBackup(
    snapshotTag: string,
    requiredBlobIds: readonly string[]
  ): Promise<
    | { status: "up_to_date"; lastCommitSha: string | null }
    | { status: "needs_upload"; missingBlobIds: string[] }
  > {
    return this.mutex.run(async () => {
      const hasManifest = (await this.readRegularFile(path.join(this.repoDir, "manifest.enc"))) !== null;
      if (hasManifest && this.state.lastSnapshotTag === snapshotTag) {
        if (this.state.lastError === null) {
          return {
            status: "up_to_date",
            lastCommitSha: this.state.lastCommitSha
          };
        }

        if (this.config.gitRemoteUrl && (await this.hasCommits())) {
          try {
            await this.runGit(
              ["push", "-u", "origin", "--", this.config.gitBranch],
              this.repoDir,
              NETWORK_GIT_TIMEOUT_MS
            );
            this.state.lastError = null;
            this.state.lastBackupAt = new Date().toISOString();
            await this.saveState();
            return {
              status: "up_to_date",
              lastCommitSha: this.state.lastCommitSha
            };
          } catch (err) {
            console.error("Retry git push failed:", err instanceof Error ? err.message : err);
            throw new Error("git push failed (check server logs)");
          }
        }
      }

      const existing = await this.listExistingBlobIds();
      const seen = new Set<string>();
      const missingBlobIds: string[] = [];

      for (const id of requiredBlobIds) {
        if (seen.has(id)) continue;
        seen.add(id);
        if (!existing.has(id)) {
          missingBlobIds.push(id);
        }
      }

      return {
        status: "needs_upload",
        missingBlobIds
      };
    });
  }

  private async rollbackWorkingTree(): Promise<void> {
    try {
      if (await this.hasCommits()) {
        await this.runGit(["reset", "--hard", "HEAD"]);
        await this.runGit(["clean", "-fd"]);
      } else {
        // Fresh unborn repo: clean index & working tree files so an initial failure
        // never leaves a partial format.json blocking future initialization.
        await fs.rm(path.join(this.repoDir, ".git", "index"), { force: true });
        await fs.rm(path.join(this.repoDir, "format.json"), { force: true });
        await fs.rm(path.join(this.repoDir, "manifest.enc"), { force: true });
        await fs.rm(path.join(this.repoDir, "blobs"), { recursive: true, force: true });
      }
    } catch (err) {
      console.error("rollbackWorkingTree failed:", err instanceof Error ? err.message : err);
    }
  }

  async commitBackup(params: {
    sessionDir: string;
    snapshotTag: string;
    activeBlobIds: readonly string[];
    manifestBytes: Uint8Array;
    format?: VaultFormat;
  }): Promise<CommitResult> {
    return this.mutex.run(async () => {
      const formatPath = path.join(this.repoDir, "format.json");
      const hasFormat = (await this.readRegularFile(formatPath)) !== null;

      if (!hasFormat && !params.format) {
        throw new Error(
          "Repository is not initialized: format.json must be provided on first backup"
        );
      }
      if (hasFormat && params.format) {
        throw new Error("Repository is already initialized: refusing to overwrite format.json");
      }

      const activeSet = new Set<string>(params.activeBlobIds);
      const existing = await this.listExistingBlobIds();

      const stagedToMove: string[] = [];
      for (const blobId of activeSet) {
        if (existing.has(blobId)) continue;
        const stagedPath = path.join(params.sessionDir, `${blobId}.enc`);
        if (!(await this.pathExists(stagedPath))) {
          throw new Error(`Missing staged blob: ${blobId}`);
        }
        stagedToMove.push(blobId);
      }

      let removedBlobs = 0;
      let commitSha: string;
      const timestamp = new Date().toISOString();

      try {
        if (params.format) {
          await this.atomicWriteFile(formatPath, `${JSON.stringify(params.format, null, 2)}\n`);
        }

        for (const blobId of stagedToMove) {
          const rel = blobRepoPath(blobId);
          const destPath = path.join(this.repoDir, rel);
          const srcPath = path.join(params.sessionDir, `${blobId}.enc`);
          await fs.mkdir(path.dirname(destPath), { recursive: true });
          try {
            await fs.link(srcPath, destPath);
          } catch {
            await fs.copyFile(srcPath, destPath);
          }
        }

        const touchedDirs = new Set<string>();
        for (const oldId of existing) {
          if (activeSet.has(oldId)) continue;
          const oldPath = path.join(this.repoDir, blobRepoPath(oldId));
          await fs.rm(oldPath, { force: true });
          touchedDirs.add(path.dirname(oldPath));
          removedBlobs += 1;
        }

        for (const dir of touchedDirs) {
          try {
            const remaining = await fs.readdir(dir);
            if (remaining.length === 0) {
              await fs.rmdir(dir);
            }
          } catch {
            // Ignore
          }
        }

        await this.atomicWriteFile(path.join(this.repoDir, "manifest.enc"), params.manifestBytes);

        await this.runGit(["add", "-A"]);

        const status = await this.runGit(["status", "--porcelain"]);
        if (status.length > 0) {
          await this.runGit(["commit", "-m", `backup: ${timestamp}`]);
          commitSha = await this.runGit(["rev-parse", "HEAD"]);
        } else if (await this.hasCommits()) {
          commitSha = await this.runGit(["rev-parse", "HEAD"]);
        } else {
          throw new Error("Nothing to commit");
        }
      } catch (err) {
        await this.rollbackWorkingTree();
        throw err;
      }

      if (this.config.gitRemoteUrl) {
        try {
          await this.runGit(
            ["push", "-u", "origin", "--", this.config.gitBranch],
            this.repoDir,
            NETWORK_GIT_TIMEOUT_MS
          );
        } catch (err) {
          console.error("git push failed:", err instanceof Error ? err.message : err);
          this.state = {
            lastSnapshotTag: params.snapshotTag,
            lastCommitSha: commitSha,
            lastBackupAt: this.state.lastBackupAt,
            lastError: "git push failed (check server logs)",
            blobCount: activeSet.size
          };
          await this.saveState();
          throw new Error("git push failed (check server logs)");
        }
      }

      this.state = {
        lastSnapshotTag: params.snapshotTag,
        lastCommitSha: commitSha,
        lastBackupAt: timestamp,
        lastError: null,
        blobCount: activeSet.size
      };
      await this.saveState();

      return {
        commitSha,
        addedBlobs: stagedToMove.length,
        removedBlobs,
        totalBlobs: activeSet.size,
        timestamp
      };
    });
  }
}
