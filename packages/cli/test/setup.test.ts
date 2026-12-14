import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  generateRandomPassphrase,
  normalizeGitRemoteToSsh,
  runSetup
} from "../src/setup.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("@oegb/cli setup", () => {
  it("normalizes GitHub inputs into SSH remote URLs and deploy-keys links", () => {
    expect(normalizeGitRemoteToSsh("octocat/vault-backup")).toEqual({
      sshUrl: "git@github.com:octocat/vault-backup.git",
      isGitHub: true,
      githubDeployKeysUrl: "https://github.com/octocat/vault-backup/settings/keys"
    });
    expect(normalizeGitRemoteToSsh("https://github.com/octocat/vault-backup")).toEqual({
      sshUrl: "git@github.com:octocat/vault-backup.git",
      isGitHub: true,
      githubDeployKeysUrl: "https://github.com/octocat/vault-backup/settings/keys"
    });
    expect(normalizeGitRemoteToSsh("git@github.com:octocat/vault-backup.git")).toEqual({
      sshUrl: "git@github.com:octocat/vault-backup.git",
      isGitHub: true,
      githubDeployKeysUrl: "https://github.com/octocat/vault-backup/settings/keys"
    });
    expect(normalizeGitRemoteToSsh("git@git.example.com:me/notes.git")).toEqual({
      sshUrl: "git@git.example.com:me/notes.git",
      isGitHub: false
    });
    expect(() => normalizeGitRemoteToSsh("--upload-pack=evil")).toThrow();
    expect(() => normalizeGitRemoteToSsh("octocat/repo\nEVIL=1")).toThrow();
  });

  it("generates high-entropy passphrases in readable groups", () => {
    const p1 = generateRandomPassphrase();
    const p2 = generateRandomPassphrase();
    expect(p1).toMatch(/^[a-z2-9]{5}(-[a-z2-9]{5}){5}$/);
    expect(p1).not.toBe(p2);
  });

  it("generates an ed25519 SSH deploy keypair, random secrets, and 0600 .env without storing passphrase", async () => {
    const dir = await makeTempDir("oegb-setup-");
    const res = await runSetup({
      outDir: dir,
      repo: "octocat/vault-backup"
    });

    expect(res.sshKeyReused).toBe(false);
    expect(res.sshPublicKey).toMatch(/^ssh-ed25519 AAAA/);
    expect(res.gitRemoteUrl).toBe("git@github.com:octocat/vault-backup.git");
    expect(res.apiToken.length).toBeGreaterThanOrEqual(40);
    expect(res.vaultPassphrase).toMatch(/^[a-z2-9]{5}(-[a-z2-9]{5}){5}$/);

    const envStat = await fs.stat(res.envPath);
    expect(envStat.mode & 0o777).toBe(0o600);
    const keyStat = await fs.stat(res.sshPrivateKeyPath);
    expect(keyStat.mode & 0o777).toBe(0o600);

    const envText = await fs.readFile(res.envPath, "utf8");
    expect(envText).toContain(`API_TOKEN=${res.apiToken}`);
    expect(envText).toContain("GIT_REMOTE_URL=git@github.com:octocat/vault-backup.git");
    expect(envText).toContain("GIT_SSH_KEY_PATH=/run/secrets/deploy_key");
    expect(envText).toContain("GIT_SSH_KNOWN_HOSTS_PATH=/run/secrets/known_hosts");
    expect(res.sshKnownHostsPath).toBeTruthy();
    const knownHosts = await fs.readFile(res.sshKnownHostsPath!, "utf8");
    expect(knownHosts).toContain("github.com ssh-ed25519 ");
    // Zero-trust invariant: vault passphrase must never be written to server .env
    expect(envText).not.toContain(res.vaultPassphrase);

    // Re-running without --force refuses to overwrite .env
    await expect(runSetup({ outDir: dir, repo: "octocat/vault-backup" })).rejects.toThrow(/already exists/);
  });
});
