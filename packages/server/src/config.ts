import fs from "node:fs";
import path from "node:path";

export interface ServerConfig {
  host: string;
  port: number;
  dataDir: string;
  apiToken: string;
  gitRemoteUrl?: string;
  gitBranch: string;
  gitAuthorName: string;
  gitAuthorEmail: string;
  gitSshKeyPath?: string;
  gitSshKnownHostsPath?: string;
  gitHttpToken?: string;
  staticDir?: string;
  corsOrigin?: string;
  trustProxyIps?: string[];
  maxBlobBytes: number;
  maxSessionBytes: number;
  maxConcurrentSessions: number;
  sessionTtlMs: number;
}

const SAFE_BRANCH_REGEX = /^[A-Za-z0-9._/-]+$/;
const SCP_SSH_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]*@[A-Za-z0-9][A-Za-z0-9._-]*:[A-Za-z0-9._/~-]+$/;

function readOptionalSecret(envValue?: string, filePath?: string): string | undefined {
  if (filePath && filePath.trim().length > 0) {
    return fs.readFileSync(filePath.trim(), "utf8").trim();
  }
  if (envValue && envValue.trim().length > 0) {
    return envValue.trim();
  }
  return undefined;
}

function validateGitBranch(branch: string): string {
  if (
    !SAFE_BRANCH_REGEX.test(branch) ||
    branch.startsWith("-") ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.includes("..")
  ) {
    throw new Error(`Invalid GIT_BRANCH: ${branch}`);
  }
  return branch;
}

export function validateGitRemoteUrl(url: string): string {
  if (url.startsWith("-") || /[\s\0\r\n]/.test(url)) {
    throw new Error("Invalid GIT_REMOTE_URL: must not start with '-' or contain whitespace");
  }
  if (url.startsWith("https://")) {
    const parsed = new URL(url);
    if (!parsed.hostname || parsed.hostname.startsWith("-")) {
      throw new Error("Invalid GIT_REMOTE_URL: invalid hostname");
    }
    if (parsed.username || parsed.password) {
      throw new Error(
        "Invalid GIT_REMOTE_URL: do not embed credentials in URL; use GIT_HTTP_TOKEN or GIT_HTTP_TOKEN_FILE"
      );
    }
    return url;
  }
  if (url.startsWith("ssh://")) {
    const parsed = new URL(url);
    if (!parsed.hostname || parsed.hostname.startsWith("-")) {
      throw new Error("Invalid GIT_REMOTE_URL: invalid hostname");
    }
    if (parsed.password || parsed.username.startsWith("-")) {
      throw new Error("Invalid GIT_REMOTE_URL: invalid SSH userinfo");
    }
    return url;
  }
  if (SCP_SSH_REGEX.test(url)) {
    const remotePath = url.slice(url.indexOf(":") + 1);
    if (remotePath.startsWith("-") || remotePath.includes("..")) {
      throw new Error("Invalid GIT_REMOTE_URL: unsafe SCP remote path");
    }
    return url;
  }
  if (path.isAbsolute(url) && !url.includes("::")) {
    return url;
  }
  throw new Error(
    "Invalid GIT_REMOTE_URL: must be an https://, ssh://, SCP-style git@host:path, or absolute local path"
  );
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const apiToken = readOptionalSecret(env.API_TOKEN, env.API_TOKEN_FILE);
  if (!apiToken) {
    throw new Error("API_TOKEN or API_TOKEN_FILE is required");
  }
  if (apiToken.length < 16) {
    throw new Error("API_TOKEN must be at least 16 characters long");
  }

  const gitHttpToken = readOptionalSecret(env.GIT_HTTP_TOKEN, env.GIT_HTTP_TOKEN_FILE);

  // Clear raw secrets from process.env after reading so they aren't retained globally.
  delete env.API_TOKEN;
  delete env.GIT_HTTP_TOKEN;

  const port = Number.parseInt(env.PORT ?? "8080", 10);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid PORT: ${env.PORT}`);
  }

  const maxBlobBytes = Number.parseInt(env.MAX_BLOB_BYTES ?? String(32 * 1024 * 1024), 10);
  if (!Number.isInteger(maxBlobBytes) || maxBlobBytes < 1024 || maxBlobBytes > 128 * 1024 * 1024) {
    throw new Error(`Invalid MAX_BLOB_BYTES: ${env.MAX_BLOB_BYTES}`);
  }

  const maxSessionBytes = Number.parseInt(
    env.MAX_SESSION_BYTES ?? String(1024 * 1024 * 1024),
    10
  );
  if (!Number.isInteger(maxSessionBytes) || maxSessionBytes < maxBlobBytes) {
    throw new Error(`Invalid MAX_SESSION_BYTES: ${env.MAX_SESSION_BYTES}`);
  }

  const gitRemoteRaw = env.GIT_REMOTE_URL?.trim() || undefined;
  const gitRemoteUrl = gitRemoteRaw ? validateGitRemoteUrl(gitRemoteRaw) : undefined;
  const gitBranch = validateGitBranch(env.GIT_BRANCH?.trim() || "main");

  const dataDir = path.resolve(env.DATA_DIR ?? "./data");
  const staticDir = env.STATIC_DIR ? path.resolve(env.STATIC_DIR) : undefined;
  const corsOrigin = env.CORS_ORIGIN?.trim() || undefined;
  const trustProxyIps = env.TRUST_PROXY_IPS
    ? env.TRUST_PROXY_IPS.split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

  return {
    host: env.HOST ?? "0.0.0.0",
    port,
    dataDir,
    apiToken,
    gitRemoteUrl,
    gitBranch,
    gitAuthorName: env.GIT_AUTHOR_NAME?.trim() || "Vault Backup",
    gitAuthorEmail: env.GIT_AUTHOR_EMAIL?.trim() || "backup@localhost",
    gitSshKeyPath: env.GIT_SSH_KEY_PATH?.trim() || undefined,
    gitSshKnownHostsPath: env.GIT_SSH_KNOWN_HOSTS_PATH?.trim() || undefined,
    gitHttpToken,
    staticDir,
    corsOrigin,
    trustProxyIps,
    maxBlobBytes,
    maxSessionBytes,
    maxConcurrentSessions: 8,
    sessionTtlMs: 60 * 60 * 1000
  };
}
