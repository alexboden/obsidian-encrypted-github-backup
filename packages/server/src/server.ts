import crypto from "node:crypto";
import fs from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import {
  AES_GCM_TAG_BYTES,
  ENVELOPE_HEADER_BYTES,
  ENVELOPE_MAGIC,
  isValidBlobId,
  parseVaultFormat,
  type VaultFormat
} from "@oegb/core";
import type { ServerConfig } from "./config.js";
import { GitBackupEngine, isSafeGitRef, isSafeRepoFilePath } from "./git.js";

const SESSION_ID_REGEX = /^[0-9a-f-]{36}$/;
const HEX_64_REGEX = /^[0-9a-f]{64}$/;
const BASE64_REGEX = /^[A-Za-z0-9+/]*={0,2}$/;
const MIN_ENVELOPE_BYTES = ENVELOPE_HEADER_BYTES + AES_GCM_TAG_BYTES;
const MAX_BLOB_IDS_PER_REQUEST = 100_000;
const MAX_CONCURRENT_LARGE_JSON = 4;

const CSP_HEADER = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "connect-src 'self' https://raw.githubusercontent.com https://api.github.com",
  "form-action 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'"
].join("; ");

const BASE_SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY"
};

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8"
};

interface ActiveSession {
  id: string;
  dir: string;
  createdAt: number;
  allowedBlobIds: Set<string>;
  uploadedByBlob: Map<string, number>;
  reservedBytes: number;
  inFlightBytes: number;
  activeUploads: number;
  committing: boolean;
}

class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
    readonly extraHeaders?: Record<string, string>
  ) {
    super(message);
  }
}

class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly max: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      const next = this.waiters.shift();
      if (next) next();
    }
  }
}

class AuthFailureLimiter {
  private readonly failures = new Map<string, number[]>();
  private readonly windowMs = 60_000;
  private readonly maxFailures = 10;
  private readonly maxKeys = 10_000;

  isLimited(key: string): boolean {
    const now = Date.now();
    const recent = (this.failures.get(key) ?? []).filter((ts) => now - ts < this.windowMs);
    if (recent.length === 0) {
      this.failures.delete(key);
      return false;
    }
    this.failures.set(key, recent);
    return recent.length >= this.maxFailures;
  }

  recordFailure(key: string): void {
    const now = Date.now();
    const recent = (this.failures.get(key) ?? []).filter((ts) => now - ts < this.windowMs);
    recent.push(now);
    this.failures.delete(key);
    this.failures.set(key, recent);
    if (this.failures.size > this.maxKeys) {
      const oldestKey = this.failures.keys().next().value;
      if (oldestKey !== undefined) {
        this.failures.delete(oldestKey);
      }
    }
  }

  sweep(): void {
    const now = Date.now();
    for (const [key, timestamps] of this.failures) {
      const recent = timestamps.filter((ts) => now - ts < this.windowMs);
      if (recent.length === 0) {
        this.failures.delete(key);
      } else {
        this.failures.set(key, recent);
      }
    }
  }
}

function normalizeIp(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.startsWith("::ffff:")) {
    return trimmed.slice(7);
  }
  return trimmed;
}

function resolveClientIp(req: IncomingMessage, trustedProxies: ReadonlySet<string>): string {
  const peer = normalizeIp(req.socket.remoteAddress ?? "unknown");
  if (trustedProxies.size === 0 || !trustedProxies.has(peer)) {
    return peer;
  }
  const xff = req.headers["x-forwarded-for"];
  const raw = Array.isArray(xff) ? xff.join(",") : (xff ?? "");
  const parts = raw
    .split(",")
    .map((p) => normalizeIp(p))
    .filter(Boolean);
  for (let i = parts.length - 1; i >= 0; i--) {
    if (!trustedProxies.has(parts[i]!)) {
      return parts[i]!;
    }
  }
  return peer;
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
  extraHeaders?: Record<string, string>
): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    ...BASE_SECURITY_HEADERS,
    ...extraHeaders,
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store"
  });
  res.end(body);
}

function applyOptionalCors(res: ServerResponse, corsOrigin?: string): void {
  if (!corsOrigin) return;
  res.setHeader("Access-Control-Allow-Origin", corsOrigin);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
}

function sha256Buffer(value: string): Buffer {
  return crypto.createHash("sha256").update(value, "utf8").digest();
}

function timingSafeBearerMatch(authHeader: string | undefined, expectedDigest: Buffer): boolean {
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return false;
  }
  const suppliedDigest = sha256Buffer(authHeader.slice(7));
  return crypto.timingSafeEqual(suppliedDigest, expectedDigest);
}

function checkContentLength(req: IncomingMessage, maxBytes: number): void {
  const raw = req.headers["content-length"];
  if (!raw) return;
  const parsed = Number.parseInt(Array.isArray(raw) ? raw[0]! : raw, 10);
  if (Number.isFinite(parsed) && parsed > maxBytes) {
    throw new HttpError(413, `Payload exceeds maximum size of ${maxBytes} bytes`);
  }
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  checkContentLength(req, maxBytes);
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new HttpError(413, `Payload exceeds maximum size of ${maxBytes} bytes`);
    }
    chunks.push(buf);
  }
  const result = Buffer.concat(chunks);
  chunks.length = 0;
  return result;
}

async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number
): Promise<Record<string, unknown>> {
  const buf = await readBody(req, maxBytes);
  let parsed: unknown;
  try {
    parsed = JSON.parse(buf.toString("utf8"));
  } catch {
    throw new HttpError(400, "Invalid JSON request body");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new HttpError(400, "Expected JSON object body");
  }
  return parsed as Record<string, unknown>;
}

function hasValidEnvelope(bytes: Uint8Array): boolean {
  if (bytes.byteLength < MIN_ENVELOPE_BYTES) return false;
  for (let i = 0; i < ENVELOPE_MAGIC.length; i++) {
    if (bytes[i] !== ENVELOPE_MAGIC[i]) return false;
  }
  return true;
}

async function streamBlobToTempFile(params: {
  req: IncomingMessage;
  tempPath: string;
  maxBlobBytes: number;
  session: ActiveSession;
  maxSessionBytes: number;
}): Promise<number> {
  const { req, tempPath, maxBlobBytes, session, maxSessionBytes } = params;
  checkContentLength(req, maxBlobBytes);

  const fh = await fs.open(tempPath, "wx", 0o600);
  let total = 0;
  let streamInFlight = 0;
  const magicBuf = Buffer.alloc(ENVELOPE_MAGIC.length);
  let magicFilled = 0;
  let failed = false;

  try {
    for await (const rawChunk of req) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      if (chunk.length === 0) continue;

      if (magicFilled < ENVELOPE_MAGIC.length) {
        const take = Math.min(ENVELOPE_MAGIC.length - magicFilled, chunk.length);
        chunk.copy(magicBuf, magicFilled, 0, take);
        magicFilled += take;
        if (magicFilled === ENVELOPE_MAGIC.length) {
          for (let i = 0; i < ENVELOPE_MAGIC.length; i++) {
            if (magicBuf[i] !== ENVELOPE_MAGIC[i]) {
              throw new HttpError(400, "Blob payload missing valid encrypted envelope header");
            }
          }
        }
      }

      if (total + chunk.length > maxBlobBytes) {
        throw new HttpError(413, `Payload exceeds maximum size of ${maxBlobBytes} bytes`);
      }

      // Reserve in-flight bytes synchronously so concurrent PUTs cannot exceed maxSessionBytes.
      if (session.reservedBytes + session.inFlightBytes + chunk.length > maxSessionBytes) {
        throw new HttpError(413, "Backup session exceeds maximum upload size");
      }
      session.inFlightBytes += chunk.length;
      streamInFlight += chunk.length;
      total += chunk.length;

      await fh.write(chunk);
    }

    if (total < MIN_ENVELOPE_BYTES) {
      throw new HttpError(400, "Blob payload is truncated or invalid");
    }

    return total;
  } catch (err) {
    failed = true;
    throw err;
  } finally {
    session.inFlightBytes -= streamInFlight;
    await fh.close().catch(() => {});
    if (failed) {
      await fs.rm(tempPath, { force: true }).catch(() => {});
    }
  }
}

export interface BackupServer {
  readonly server: http.Server;
  readonly engine: GitBackupEngine;
  start(): Promise<{ host: string; port: number }>;
  stop(): Promise<void>;
}

export async function createBackupServer(config: ServerConfig): Promise<BackupServer> {
  const engine = new GitBackupEngine(config);
  await engine.init();

  const expectedTokenDigest = sha256Buffer(config.apiToken);
  const trustedProxies = new Set<string>((config.trustProxyIps ?? []).map(normalizeIp));
  const authLimiter = new AuthFailureLimiter();
  const largeJsonSemaphore = new Semaphore(MAX_CONCURRENT_LARGE_JSON);
  const sessions = new Map<string, ActiveSession>();

  const cleanupSession = async (sessionId: string): Promise<void> => {
    const sess = sessions.get(sessionId);
    sessions.delete(sessionId);
    const dir = sess?.dir ?? path.join(engine.stagingRoot, sessionId);
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  };

  const pruneExpiredSessions = async (): Promise<void> => {
    const cutoff = Date.now() - config.sessionTtlMs;
    const expired: string[] = [];
    for (const [id, sess] of sessions) {
      if (!sess.committing && sess.activeUploads === 0 && sess.createdAt < cutoff) {
        expired.push(id);
      }
    }
    for (const id of expired) {
      await cleanupSession(id);
    }
  };

  const gcInterval = setInterval(() => {
    authLimiter.sweep();
    void pruneExpiredSessions();
  }, 5 * 60 * 1000);
  gcInterval.unref();

  const serveStatic = async (
    pathname: string,
    isHead: boolean,
    res: ServerResponse
  ): Promise<void> => {
    if (!config.staticDir) {
      sendJson(res, 404, { error: "Not found" });
      return;
    }

    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      throw new HttpError(400, "Malformed URL encoding");
    }

    const rel = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
    const staticRoot = path.resolve(config.staticDir);
    const resolved = path.resolve(staticRoot, rel);

    if (!resolved.startsWith(`${staticRoot}${path.sep}`) && resolved !== staticRoot) {
      throw new HttpError(403, "Forbidden");
    }

    let filePath = resolved;
    try {
      const stat = await fs.stat(filePath);
      if (stat.isDirectory()) {
        filePath = path.join(filePath, "index.html");
      }
    } catch {
      filePath = path.join(staticRoot, "index.html");
    }

    // Verify canonical realpath stays inside STATIC_DIR (blocks symlinks escaping staticRoot).
    let realRoot: string;
    let realFile: string;
    let fileStat: Awaited<ReturnType<typeof fs.stat>>;
    try {
      [realRoot, realFile] = await Promise.all([fs.realpath(staticRoot), fs.realpath(filePath)]);
      const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
      if (realFile !== realRoot && !realFile.startsWith(rootPrefix)) {
        throw new HttpError(403, "Forbidden");
      }
      fileStat = await fs.stat(realFile);
      if (!fileStat.isFile()) {
        sendJson(res, 404, { error: "Not found" });
        return;
      }
    } catch (err) {
      if (err instanceof HttpError) throw err;
      sendJson(res, 404, { error: "Not found" });
      return;
    }

    const ext = path.extname(realFile).toLowerCase();
    const headers = {
      ...BASE_SECURITY_HEADERS,
      "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream",
      "Content-Length": fileStat.size,
      "Content-Security-Policy": CSP_HEADER
    };

    if (isHead) {
      res.writeHead(200, headers);
      res.end();
      return;
    }

    const data = await fs.readFile(realFile);
    res.writeHead(200, headers);
    res.end(data);
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = req.method ?? "GET";
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      throw new HttpError(400, "Invalid request URL");
    }
    const pathname = url.pathname;

    if (pathname.startsWith("/api/")) {
      applyOptionalCors(res, config.corsOrigin);
      if (method === "OPTIONS") {
        res.writeHead(config.corsOrigin ? 204 : 405, BASE_SECURITY_HEADERS);
        res.end();
        return;
      }
    }

    if (method === "GET" && pathname === "/api/v1/health") {
      const health = await engine.getPublicHealth();
      sendJson(res, health.ok ? 200 : 503, health);
      return;
    }

    if (pathname.startsWith("/api/v1/")) {
      const clientKey = resolveClientIp(req, trustedProxies);
      if (authLimiter.isLimited(clientKey)) {
        throw new HttpError(429, "Too many failed authentication attempts", {
          "Retry-After": "60"
        });
      }
      if (!timingSafeBearerMatch(req.headers.authorization, expectedTokenDigest)) {
        authLimiter.recordFailure(clientKey);
        throw new HttpError(401, "Unauthorized");
      }

      if (method === "GET" && pathname === "/api/v1/status") {
        const status = await engine.getDetailedStatus();
        sendJson(res, status.ok ? 200 : 503, status);
        return;
      }

      if (method === "GET" && pathname === "/api/v1/format") {
        const format = await engine.getFormat();
        if (!format) {
          throw new HttpError(404, "Vault repository not initialized yet");
        }
        sendJson(res, 200, format);
        return;
      }

      if (method === "GET" && pathname === "/api/v1/repo/commits") {
        const limitParam = Number.parseInt(url.searchParams.get("limit") ?? "25", 10);
        const commits = await engine.listCommits(Number.isFinite(limitParam) ? limitParam : 25);
        sendJson(res, 200, commits);
        return;
      }

      if (method === "GET" && pathname === "/api/v1/repo/file") {
        const repoPath = url.searchParams.get("path") ?? "";
        const ref = url.searchParams.get("ref") ?? undefined;
        if (!isSafeRepoFilePath(repoPath)) {
          throw new HttpError(400, "Invalid repository file path");
        }
        if (ref && !isSafeGitRef(ref)) {
          throw new HttpError(400, "Invalid git ref");
        }
        const bytes = await engine.readRepoFile(repoPath, ref);
        if (!bytes) {
          throw new HttpError(404, `File not found: ${repoPath}`);
        }
        res.writeHead(200, {
          ...BASE_SECURITY_HEADERS,
          "Content-Type": repoPath.endsWith(".json")
            ? "application/json; charset=utf-8"
            : "application/octet-stream",
          "Content-Length": bytes.length,
          "Cache-Control": "no-store"
        });
        res.end(bytes);
        return;
      }

      if (method === "POST" && pathname === "/api/v1/backups/plan") {
        const body = await largeJsonSemaphore.run(() => readJsonBody(req, 16 * 1024 * 1024));
        const snapshotTag = body.snapshotTag;
        const requiredBlobIds = body.requiredBlobIds;

        if (typeof snapshotTag !== "string" || !HEX_64_REGEX.test(snapshotTag)) {
          throw new HttpError(400, "Invalid snapshotTag");
        }
        if (!Array.isArray(requiredBlobIds) || requiredBlobIds.length > MAX_BLOB_IDS_PER_REQUEST) {
          throw new HttpError(400, "Invalid requiredBlobIds");
        }
        for (const id of requiredBlobIds) {
          if (typeof id !== "string" || !isValidBlobId(id)) {
            throw new HttpError(400, "Invalid blobId in requiredBlobIds");
          }
        }

        const plan = await engine.planBackup(snapshotTag, requiredBlobIds as string[]);
        if (plan.status === "up_to_date") {
          sendJson(res, 200, plan);
          return;
        }

        await pruneExpiredSessions();
        if (sessions.size >= config.maxConcurrentSessions) {
          throw new HttpError(429, "Too many concurrent backup sessions");
        }

        const sessionId = crypto.randomUUID();
        const sessionDir = path.join(engine.stagingRoot, sessionId);
        // Reserve session slot synchronously before awaiting fs.mkdir (prevents concurrent cap bypass).
        sessions.set(sessionId, {
          id: sessionId,
          dir: sessionDir,
          createdAt: Date.now(),
          allowedBlobIds: new Set(plan.missingBlobIds),
          uploadedByBlob: new Map(),
          reservedBytes: 0,
          inFlightBytes: 0,
          activeUploads: 0,
          committing: false
        });
        try {
          await fs.mkdir(sessionDir, { recursive: true });
        } catch (err) {
          sessions.delete(sessionId);
          throw err;
        }

        sendJson(res, 200, {
          status: "needs_upload",
          sessionId,
          missingBlobIds: plan.missingBlobIds
        });
        return;
      }

      const blobMatch = pathname.match(/^\/api\/v1\/backups\/([^/]+)\/blobs\/([^/]+)$/);
      if (method === "PUT" && blobMatch) {
        const sessionId = blobMatch[1]!;
        const blobId = blobMatch[2]!;
        if (!SESSION_ID_REGEX.test(sessionId) || !sessions.has(sessionId)) {
          throw new HttpError(404, "Unknown or expired backup session");
        }
        if (!isValidBlobId(blobId)) {
          throw new HttpError(400, "Invalid blobId");
        }
        const sess = sessions.get(sessionId)!;
        if (sess.committing) {
          throw new HttpError(409, "Backup session is already committing");
        }
        if (!sess.allowedBlobIds.has(blobId)) {
          throw new HttpError(400, "Blob was not requested in backup plan");
        }

        sess.activeUploads += 1;
        const tempPath = path.join(
          sess.dir,
          `${blobId}.${crypto.randomBytes(6).toString("hex")}.tmp`
        );
        try {
          const writtenBytes = await streamBlobToTempFile({
            req,
            tempPath,
            maxBlobBytes: config.maxBlobBytes,
            session: sess,
            maxSessionBytes: config.maxSessionBytes
          });

          if (sess.committing || !sessions.has(sessionId)) {
            await fs.rm(tempPath, { force: true }).catch(() => {});
            throw new HttpError(409, "Backup session closed during upload");
          }

          try {
            await fs.rename(tempPath, path.join(sess.dir, `${blobId}.enc`));
          } catch (err) {
            await fs.rm(tempPath, { force: true }).catch(() => {});
            throw err;
          }

          // Recompute reservedBytes synchronously after rename (no await between read and write).
          const prevBytes = sess.uploadedByBlob.get(blobId) ?? 0;
          sess.uploadedByBlob.set(blobId, writtenBytes);
          sess.reservedBytes = sess.reservedBytes - prevBytes + writtenBytes;
        } finally {
          sess.activeUploads -= 1;
        }

        res.writeHead(204, BASE_SECURITY_HEADERS);
        res.end();
        return;
      }

      const commitMatch = pathname.match(/^\/api\/v1\/backups\/([^/]+)\/commit$/);
      if (method === "POST" && commitMatch) {
        const sessionId = commitMatch[1]!;
        if (!SESSION_ID_REGEX.test(sessionId) || !sessions.has(sessionId)) {
          throw new HttpError(404, "Unknown or expired backup session");
        }
        const sess = sessions.get(sessionId)!;
        if (sess.committing || sess.activeUploads > 0) {
          throw new HttpError(409, "Backup session has active uploads or is already committing");
        }
        sess.committing = true;

        let commitStarted = false;
        try {
          const body = await largeJsonSemaphore.run(() => readJsonBody(req, 32 * 1024 * 1024));
          const snapshotTag = body.snapshotTag;
          const activeBlobIds = body.activeBlobIds;
          const manifestBase64 = body.manifestBase64;

          if (typeof snapshotTag !== "string" || !HEX_64_REGEX.test(snapshotTag)) {
            throw new HttpError(400, "Invalid snapshotTag");
          }
          if (!Array.isArray(activeBlobIds) || activeBlobIds.length > MAX_BLOB_IDS_PER_REQUEST) {
            throw new HttpError(400, "Invalid activeBlobIds");
          }
          for (const id of activeBlobIds) {
            if (typeof id !== "string" || !isValidBlobId(id)) {
              throw new HttpError(400, "Invalid blobId in activeBlobIds");
            }
          }
          if (
            typeof manifestBase64 !== "string" ||
            manifestBase64.length === 0 ||
            manifestBase64.length % 4 !== 0 ||
            !BASE64_REGEX.test(manifestBase64)
          ) {
            throw new HttpError(400, "Invalid manifestBase64");
          }

          const manifestBytes = Buffer.from(manifestBase64, "base64");
          if (!hasValidEnvelope(manifestBytes)) {
            throw new HttpError(400, "Manifest missing valid encrypted envelope");
          }

          let format: VaultFormat | undefined;
          if (body.format !== undefined) {
            try {
              format = parseVaultFormat(body.format);
            } catch (err) {
              throw new HttpError(400, err instanceof Error ? err.message : "Invalid format.json");
            }
          }

          commitStarted = true;
          const result = await engine.commitBackup({
            sessionDir: sess.dir,
            snapshotTag,
            activeBlobIds: activeBlobIds as string[],
            manifestBytes,
            format
          });
          await cleanupSession(sessionId);
          sendJson(res, 200, { status: "committed", ...result });
          return;
        } catch (err) {
          if (commitStarted) {
            await cleanupSession(sessionId);
          } else {
            sess.committing = false;
          }
          if (err instanceof HttpError) throw err;
          const msg = err instanceof Error ? err.message : String(err);
          const isClientError =
            msg.startsWith("Missing staged blob") ||
            msg.startsWith("Repository is not initialized") ||
            msg.startsWith("Repository is already initialized");
          if (isClientError) {
            throw new HttpError(400, msg);
          }
          console.error("Backup commit failed:", msg);
          throw new HttpError(500, "Backup commit failed (check server logs)");
        }
      }

      const abortMatch = pathname.match(/^\/api\/v1\/backups\/([^/]+)$/);
      if (method === "DELETE" && abortMatch) {
        const sessionId = abortMatch[1]!;
        if (SESSION_ID_REGEX.test(sessionId)) {
          const sess = sessions.get(sessionId);
          if (sess && (sess.committing || sess.activeUploads > 0)) {
            throw new HttpError(409, "Cannot abort session while uploads or commit are active");
          }
          await cleanupSession(sessionId);
        }
        res.writeHead(204, BASE_SECURITY_HEADERS);
        res.end();
        return;
      }

      throw new HttpError(404, "API route not found");
    }

    if (method === "GET" || method === "HEAD") {
      await serveStatic(pathname, method === "HEAD", res);
      return;
    }

    throw new HttpError(405, "Method not allowed");
  };

  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch((err) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (err instanceof HttpError) {
        sendJson(res, err.statusCode, { error: err.message }, err.extraHeaders);
      } else {
        console.error("Unhandled request error:", err instanceof Error ? err.message : err);
        sendJson(res, 500, { error: "Internal server error" });
      }
    });
  });

  server.headersTimeout = 15_000;
  server.requestTimeout = 120_000;
  server.keepAliveTimeout = 10_000;

  return {
    server,
    engine,
    start(): Promise<{ host: string; port: number }> {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(config.port, config.host, () => {
          server.off("error", reject);
          const addr = server.address();
          if (typeof addr === "object" && addr) {
            resolve({ host: addr.address, port: addr.port });
          } else {
            resolve({ host: config.host, port: config.port });
          }
        });
      });
    },
    async stop(): Promise<void> {
      clearInterval(gcInterval);
      try {
        await new Promise<void>((resolve, reject) => {
          const forceTimer = setTimeout(() => {
            server.closeAllConnections();
          }, 5000);
          forceTimer.unref();
          server.close((err) => {
            clearTimeout(forceTimer);
            if (err) reject(err);
            else resolve();
          });
          server.closeIdleConnections();
        });
      } finally {
        await engine.waitForIdle();
        for (const id of [...sessions.keys()]) {
          await cleanupSession(id);
        }
        await engine.close();
      }
    }
  };
}
