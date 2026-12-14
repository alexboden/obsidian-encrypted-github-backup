import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { Writable } from "node:stream";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

// Unambiguous 31-character alphabet; sampled via crypto.randomInt for zero modulo bias (~148.6 bits)
const PASSPHRASE_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

const SAFE_BRANCH_REGEX = /^[A-Za-z0-9._/-]+$/;
const SAFE_GH_NAME_REGEX = /^[A-Za-z0-9_.-]+$/;
const SAFE_SCP_SSH_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]*@[A-Za-z0-9][A-Za-z0-9._-]*:[A-Za-z0-9._/~-]+$/;
const SAFE_ENV_VALUE_REGEX = /^[^\s$#'"\0\r\n]+$/;

// Official GitHub SSH host keys (https://api.github.com/meta)
export const GITHUB_KNOWN_HOSTS = [
  "github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl",
  "github.com ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBEmKSENjQEezOmxkZMy7opKgwFB9nkt5YRrYMjNuG5N87uRgg6CLrbo5wAdT/y6v0mKV0U2w0WZ2YB/++Tpockg=",
  "github.com ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQCj7ndNxQowgcQnjshcLrqPEiiphnt+VTTvDP6mHBL9j1aNUkY4Ue1gvwnGLVlOhGeYrnZaMgRK6+PKCUXaDbC7qtbW8gIkhL7aGCsOr/C56SJMy/BCZfxd1nWzAOxSDPgVsmerOBYfNqltV9/hWCqBywINIR+5dIg6JTJ72pcEpEjcYgXkE2YEFXV1JHnsKgbLWNlhScqb2UmyRkQyytRLtL+38TGxkxCflmO+5Z8CSSNY7GidjMIZ7Q4zMjA2n1nGrlTDkzwDCsw+wqFPGQA179cnfGWOWRVruj16z6XyvxvjJwbz0wQZ75XK5tKSb7FNyeIEs4TT4jk+S4dhPeAUC5y+bDYirYgM4GC7uEnztnZyaVWQ7B381AK4Qdrwt51ZqExKbQpTUNn+EjqoTwvqNj4kqx5QUCI0ThS/YkOxJCXmPUWZbhjpCg56i+2aB6CmK2JGhn57K5mj0MNdBXA4/WnwH6XoPWJzK5Nyu2zB3nAZp+S5hpQs+p1vN1/wsjk=",
  ""
].join("\n");

export function generateRandomPassphrase(groups = 6, groupLen = 5): string {
  const parts: string[] = [];
  for (let g = 0; g < groups; g++) {
    let chunk = "";
    for (let i = 0; i < groupLen; i++) {
      chunk += PASSPHRASE_ALPHABET[crypto.randomInt(0, PASSPHRASE_ALPHABET.length)]!;
    }
    parts.push(chunk);
  }
  return parts.join("-");
}

export function generateApiToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

export interface NormalizedGitRemote {
  sshUrl: string;
  isGitHub: boolean;
  githubDeployKeysUrl?: string;
}

function assertValidGhPart(value: string, label: string): string {
  if (!value || value === "." || value === ".." || !SAFE_GH_NAME_REGEX.test(value)) {
    throw new Error(`Invalid GitHub ${label}: ${value}`);
  }
  return value;
}

export function normalizeGitRemoteToSsh(input: string): NormalizedGitRemote {
  const trimmed = input.trim().replace(/\/+$/, "");
  if (!trimmed || trimmed.startsWith("-") || !SAFE_ENV_VALUE_REGEX.test(trimmed)) {
    throw new Error("Invalid Git repository: contains unsafe characters or leading '-'");
  }

  // Shorthand: owner/repo
  const shortMatch = trimmed.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/);
  if (shortMatch) {
    const owner = assertValidGhPart(shortMatch[1]!, "owner");
    const repo = assertValidGhPart(shortMatch[2]!, "repository");
    return {
      sshUrl: `git@github.com:${owner}/${repo}.git`,
      isGitHub: true,
      githubDeployKeysUrl: `https://github.com/${owner}/${repo}/settings/keys`
    };
  }

  // SSH URL: git@github.com:owner/repo(.git)
  const ghSshMatch = trimmed.match(/^git@github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/);
  if (ghSshMatch) {
    const owner = assertValidGhPart(ghSshMatch[1]!, "owner");
    const repo = assertValidGhPart(ghSshMatch[2]!, "repository");
    return {
      sshUrl: `git@github.com:${owner}/${repo}.git`,
      isGitHub: true,
      githubDeployKeysUrl: `https://github.com/${owner}/${repo}/settings/keys`
    };
  }

  // HTTPS GitHub URL
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    const url = new URL(trimmed);
    if (url.hostname === "github.com" || url.hostname === "www.github.com") {
      const parts = url.pathname.split("/").filter(Boolean);
      if (parts.length < 2) {
        throw new Error("GitHub URL must include owner and repository");
      }
      const owner = assertValidGhPart(parts[0]!, "owner");
      const repo = assertValidGhPart(parts[1]!.replace(/\.git$/, ""), "repository");
      return {
        sshUrl: `git@github.com:${owner}/${repo}.git`,
        isGitHub: true,
        githubDeployKeysUrl: `https://github.com/${owner}/${repo}/settings/keys`
      };
    }
    throw new Error("For non-GitHub hosts, provide an SSH URL (e.g. git@host:user/repo.git)");
  }

  // Generic ssh:// URL
  if (trimmed.startsWith("ssh://")) {
    const parsed = new URL(trimmed);
    if (!parsed.hostname || parsed.hostname.startsWith("-") || parsed.password || parsed.username.startsWith("-")) {
      throw new Error("Invalid ssh:// URL");
    }
    return { sshUrl: trimmed, isGitHub: false };
  }

  // Generic SCP-style SSH URL (git@host:path)
  if (SAFE_SCP_SSH_REGEX.test(trimmed)) {
    const remotePath = trimmed.slice(trimmed.indexOf(":") + 1);
    if (!remotePath.startsWith("-") && !remotePath.includes("..")) {
      return { sshUrl: trimmed, isGitHub: false };
    }
  }

  throw new Error(`Could not parse Git repository: ${input}`);
}

export async function promptMasked(promptText: string): Promise<string> {
  if (!process.stdin.isTTY) {
    const MAX_STDIN_BYTES = 16 * 1024;
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for await (const raw of process.stdin) {
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        total += buf.length;
        if (total > MAX_STDIN_BYTES) {
          throw new Error("Passphrase input exceeds maximum length");
        }
        chunks.push(buf);
      }
      const joined = Buffer.concat(chunks);
      try {
        return joined.toString("utf8").split(/\r?\n/, 1)[0] ?? "";
      } finally {
        joined.fill(0);
      }
    } finally {
      for (const c of chunks) c.fill(0);
    }
  }

  let muted = false;
  const mutedOutput = new Writable({
    write(chunk, encoding, callback) {
      if (!muted) {
        process.stderr.write(chunk, encoding);
      }
      callback();
    }
  });

  const rl = readline.createInterface({
    input: process.stdin,
    output: mutedOutput,
    terminal: true,
    historySize: 0
  });

  const onSignal = (sig: NodeJS.Signals) => {
    rl.close();
    process.stderr.write("\n");
    process.kill(process.pid, sig);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    process.stderr.write(promptText);
    muted = true;
    const answer = await rl.question("");
    return answer;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    rl.close();
    process.stderr.write("\n");
  }
}

export async function copyToClipboard(text: string): Promise<boolean> {
  const candidates: Array<{ cmd: string; args: string[] }> =
    process.platform === "darwin"
      ? [{ cmd: "pbcopy", args: [] }]
      : process.platform === "win32"
        ? [{ cmd: "clip", args: [] }]
        : [
            { cmd: "wl-copy", args: [] },
            { cmd: "xclip", args: ["-selection", "clipboard"] },
            { cmd: "xsel", args: ["--clipboard", "--input"] }
          ];

  for (const { cmd, args } of candidates) {
    const ok = await new Promise<boolean>((resolve) => {
      const child = spawn(cmd, args, { stdio: ["pipe", "ignore", "ignore"] });
      child.on("error", () => resolve(false));
      child.stdin.on("error", () => resolve(false));
      child.on("close", (code) => resolve(code === 0));
      child.stdin.end(text);
    });
    if (ok) return true;
  }
  return false;
}

export interface SetupOptions {
  outDir: string;
  repo: string;
  branch?: string;
  passphrase?: string;
  apiToken?: string;
  force?: boolean;
  rotateKey?: boolean;
}

export interface SetupResult {
  envPath: string;
  sshPrivateKeyPath: string;
  sshPublicKeyPath: string;
  sshKnownHostsPath?: string;
  sshPublicKey: string;
  sshKeyReused: boolean;
  gitRemoteUrl: string;
  githubDeployKeysUrl?: string;
  gitBranch: string;
  apiToken: string;
  vaultPassphrase: string;
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export async function runSetup(options: SetupOptions): Promise<SetupResult> {
  const outDir = path.resolve(options.outDir);
  const secretsDir = path.join(outDir, "secrets");
  const sshPrivateKeyPath = path.join(secretsDir, "deploy_key");
  const sshPublicKeyPath = `${sshPrivateKeyPath}.pub`;
  const sshKnownHostsPath = path.join(secretsDir, "known_hosts");
  const envPath = path.join(outDir, ".env");

  const normalized = normalizeGitRemoteToSsh(options.repo);
  const gitBranch = options.branch?.trim() || "main";
  if (
    !SAFE_BRANCH_REGEX.test(gitBranch) ||
    gitBranch.startsWith("-") ||
    gitBranch.includes("..")
  ) {
    throw new Error(`Invalid Git branch name: ${gitBranch}`);
  }

  const apiToken = options.apiToken ?? generateApiToken();
  if (!apiToken || !SAFE_ENV_VALUE_REGEX.test(apiToken)) {
    throw new Error("Invalid apiToken: contains unsafe characters for .env");
  }
  const vaultPassphrase =
    options.passphrase !== undefined && options.passphrase.length > 0
      ? options.passphrase
      : generateRandomPassphrase();

  // Check .env existence BEFORE mutating secrets/deploy_key or known_hosts.
  try {
    const envStat = await fs.lstat(envPath);
    if (envStat.isDirectory()) {
      throw new Error(`${envPath} is a directory; refusing to overwrite`);
    }
    if (!options.force) {
      throw new Error(`${envPath} already exists. Re-run with --force to overwrite it.`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }

  await fs.mkdir(secretsDir, { recursive: true, mode: 0o700 });
  await fs.chmod(secretsDir, 0o700).catch(() => {});

  let sshKeyReused = false;
  const hasExistingKeypair =
    (await pathExists(sshPrivateKeyPath)) && (await pathExists(sshPublicKeyPath));

  if (hasExistingKeypair && !options.rotateKey) {
    const keyStat = await fs.lstat(sshPrivateKeyPath);
    if (!keyStat.isFile() || keyStat.isSymbolicLink()) {
      throw new Error(`${sshPrivateKeyPath} must be a regular file`);
    }
    await fs.chmod(sshPrivateKeyPath, 0o600);
    sshKeyReused = true;
  } else {
    await fs.rm(sshPrivateKeyPath, { force: true });
    await fs.rm(sshPublicKeyPath, { force: true });
    await execFileAsync("ssh-keygen", [
      "-t",
      "ed25519",
      "-N",
      "",
      "-C",
      "obsidian-encrypted-github-backup",
      "-f",
      sshPrivateKeyPath,
      "-q"
    ]);
    await fs.chmod(sshPrivateKeyPath, 0o600);
  }

  const sshPublicKey = (await fs.readFile(sshPublicKeyPath, "utf8")).trim();

  let writtenKnownHostsPath: string | undefined;
  if (normalized.isGitHub) {
    await fs.writeFile(sshKnownHostsPath, GITHUB_KNOWN_HOSTS, { mode: 0o600 });
    writtenKnownHostsPath = sshKnownHostsPath;
  }

  const envLines = [
    "# Generated by `oegb setup` (never commit this file)",
    `API_TOKEN=${apiToken}`,
    `GIT_REMOTE_URL=${normalized.sshUrl}`,
    `GIT_BRANCH=${gitBranch}`,
    "GIT_SSH_KEY_PATH=/run/secrets/deploy_key"
  ];
  if (writtenKnownHostsPath) {
    envLines.push("GIT_SSH_KNOWN_HOSTS_PATH=/run/secrets/known_hosts");
  }
  envLines.push("");

  // Atomic exclusive 0600 write with cleanup on error
  const envTmp = `${envPath}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  const openFlags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (fsConstants.O_NOFOLLOW ?? 0);
  try {
    const fh = await fs.open(envTmp, openFlags, 0o600);
    try {
      await fh.chmod(0o600).catch(() => {});
      await fh.writeFile(envLines.join("\n"), "utf8");
    } finally {
      await fh.close();
    }
    await fs.rename(envTmp, envPath);
  } catch (err) {
    await fs.rm(envTmp, { force: true }).catch(() => {});
    throw err;
  }

  return {
    envPath,
    sshPrivateKeyPath,
    sshPublicKeyPath,
    sshKnownHostsPath: writtenKnownHostsPath,
    sshPublicKey,
    sshKeyReused,
    gitRemoteUrl: normalized.sshUrl,
    githubDeployKeysUrl: normalized.githubDeployKeysUrl,
    gitBranch,
    apiToken,
    vaultPassphrase
  };
}

export async function runInteractiveSetup(cliFlags: {
  outDir: string;
  repo?: string;
  branch?: string;
  passphrase?: string;
  force: boolean;
  rotateKey: boolean;
  nonInteractive: boolean;
  clipboard: boolean;
}): Promise<void> {
  let repo = cliFlags.repo;
  let branch = cliFlags.branch ?? "main";
  let passphrase = cliFlags.passphrase;
  let passphraseWasGenerated = false;

  let rl = !cliFlags.nonInteractive
    ? readline.createInterface({ input: process.stdin, output: process.stdout })
    : null;

  try {
    if (!repo) {
      if (!rl) {
        throw new Error("Missing required --repo <owner/repo> in non-interactive mode");
      }
      repo = (await rl.question("GitHub repository (owner/repo or URL): ")).trim();
      if (!repo) {
        throw new Error("Repository is required");
      }
    }

    if (rl && !cliFlags.branch) {
      const branchAns = (await rl.question(`Git branch [${branch}]: `)).trim();
      if (branchAns) branch = branchAns;
    }

    if (rl && !passphrase) {
      const defaultPass = generateRandomPassphrase();
      console.log(`\nGenerated strong random vault passphrase:\n  ${defaultPass}`);
      const customChoice = (await rl.question("Use this generated passphrase? [Y/n]: "))
        .trim()
        .toLowerCase();
      if (customChoice === "n" || customChoice === "no") {
        rl.close();
        rl = null;
        const customPass = await promptMasked("Enter your custom vault passphrase (hidden): ");
        if (!customPass) throw new Error("Passphrase cannot be empty");
        passphrase = customPass;
        rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      } else {
        passphrase = defaultPass;
        passphraseWasGenerated = true;
      }
    } else if (!passphrase) {
      passphraseWasGenerated = true;
    }

    const result = await runSetup({
      outDir: cliFlags.outDir,
      repo,
      branch,
      passphrase,
      force: cliFlags.force,
      rotateKey: cliFlags.rotateKey
    });

    console.log("\nSetup complete!\n");
    console.log(`  .env written:     ${result.envPath} (mode 0600)`);
    console.log(
      `  SSH deploy key:   ${result.sshPrivateKeyPath} (${result.sshKeyReused ? "reused existing" : "generated ed25519"})`
    );
    if (result.sshKnownHostsPath) {
      console.log(`  SSH known_hosts:  ${result.sshKnownHostsPath} (pinned GitHub host keys)`);
    }
    console.log(`  Git remote (SSH): ${result.gitRemoteUrl} (branch: ${result.gitBranch})`);

    console.log("\n1) Add this SSH public key as a GitHub Deploy Key (check 'Allow write access'):");
    if (result.githubDeployKeysUrl) {
      console.log(`   ${result.githubDeployKeysUrl}`);
    }
    console.log(`\n   ${result.sshPublicKey}\n`);

    if (passphraseWasGenerated && !cliFlags.nonInteractive) {
      console.log("2) Save your generated Vault Passphrase in your password manager (NEVER stored on the server):");
      console.log(`   ${result.vaultPassphrase}\n`);
    } else {
      console.log("2) Keep your Vault Passphrase saved in your password manager (NEVER stored on the server).\n");
    }

    if (!cliFlags.nonInteractive) {
      console.log("3) Enter your API Token (written to .env) and Vault Passphrase in the Obsidian plugin settings.");
      console.log(`   API Token:        ${result.apiToken}\n`);
    } else {
      console.log(`3) API Token was written to ${result.envPath} (mode 0600).`);
    }

    if (rl) {
      let wantCopy = cliFlags.clipboard;
      if (!wantCopy) {
        const ans = (
          await rl.question("Copy SSH public key, passphrase, and API token to clipboard? [y/N]: ")
        )
          .trim()
          .toLowerCase();
        wantCopy = ans === "y" || ans === "yes";
      }
      if (wantCopy && (await copyToClipboard(result.sshPublicKey))) {
        console.log("-> Copied SSH public key to clipboard. Paste it into GitHub Deploy Keys.");
        await rl.question("   Press Enter to copy Vault Passphrase to clipboard next...");
        if (await copyToClipboard(result.vaultPassphrase)) {
          console.log("-> Copied Vault Passphrase to clipboard. Save it in your password manager & Obsidian.");
        }
        await rl.question("   Press Enter to copy API Token to clipboard next...");
        if (await copyToClipboard(result.apiToken)) {
          console.log("-> Copied API Token to clipboard. Paste it into Obsidian plugin settings.");
        }
        await rl.question("   Press Enter to clear the clipboard when done...");
        await copyToClipboard("");
      }
    }

    console.log("\n4) Start the Docker server:");
    console.log("   docker compose up -d --build\n");
  } finally {
    rl?.close();
  }
}
