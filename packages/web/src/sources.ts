import { blobRepoPath, readRepoZip } from "@oegb/core";

export interface CommitSummary {
  sha: string;
  date: string;
  message: string;
}

export interface RepoSource {
  readonly label: string;
  readFile(repoPath: string): Promise<Uint8Array>;
}

export interface ParsedGitHubRepo {
  owner: string;
  repo: string;
  ref?: string;
}

function assertValidGitHubName(name: string, label: string): string {
  if (!name || name === "." || name === ".." || !/^[A-Za-z0-9_.-]+$/.test(name)) {
    throw new Error(`Invalid GitHub ${label}`);
  }
  return name;
}

function hasUnsafeRefChars(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return /[\s\\]/.test(text);
}

export function encodeGitRef(ref: string): string {
  const trimmed = ref.trim();
  if (
    !trimmed ||
    trimmed.startsWith("/") ||
    trimmed.endsWith("/") ||
    trimmed.includes("@{") ||
    hasUnsafeRefChars(trimmed)
  ) {
    throw new Error("Invalid Git branch or commit ref");
  }
  const segments = trimmed.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg.includes("..")) {
      throw new Error("Invalid Git branch or commit ref");
    }
  }
  return segments.map((seg) => encodeURIComponent(seg)).join("/");
}

export function parseGitHubInput(raw: string): ParsedGitHubRepo {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) {
    throw new Error("Enter a GitHub repository URL or owner/repo");
  }

  const shortMatch = trimmed.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:@([^\s]+))?$/);
  if (shortMatch) {
    return {
      owner: assertValidGitHubName(shortMatch[1]!, "owner"),
      repo: assertValidGitHubName(shortMatch[2]!, "repository"),
      ref: shortMatch[3]
    };
  }

  let url: URL;
  try {
    url = new URL(trimmed.startsWith("http") ? trimmed : `https://${trimmed}`);
  } catch {
    throw new Error("Invalid GitHub repository URL");
  }

  if (url.hostname !== "github.com" && url.hostname !== "www.github.com") {
    throw new Error("URL must point to github.com");
  }

  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length < 2) {
    throw new Error("URL must include owner and repository name");
  }

  const owner = assertValidGitHubName(parts[0]!, "owner");
  const repo = assertValidGitHubName(parts[1]!.replace(/\.git$/, ""), "repository");
  let ref: string | undefined;
  if (parts[2] === "tree" && parts.length >= 4) {
    ref = parts.slice(3).join("/");
  } else if (parts[2] === "commit" && parts[3]) {
    ref = parts[3];
  }

  return { owner, repo, ref };
}

export async function listGitHubCommits(
  owner: string,
  repo: string,
  token?: string,
  ref?: string
): Promise<CommitSummary[]> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json"
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const params = new URLSearchParams({ per_page: "25" });
  if (ref && ref.trim()) {
    encodeGitRef(ref);
    params.set("sha", ref.trim());
  }
  const res = await fetch(
    `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits?${params.toString()}`,
    { headers, cache: "no-store" }
  );
  if (!res.ok) {
    throw new Error(`Could not load commits (HTTP ${res.status})`);
  }
  const data = (await res.json()) as Array<{
    sha: string;
    commit: { message: string; committer?: { date?: string }; author?: { date?: string } };
  }>;
  return data.map((item) => ({
    sha: item.sha,
    date: item.commit.committer?.date ?? item.commit.author?.date ?? "",
    message: item.commit.message.split("\n")[0] ?? ""
  }));
}

export function createPublicGitHubSource(owner: string, repo: string, ref: string): RepoSource {
  const safeRef = encodeGitRef(ref);
  const base = `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${safeRef}`;
  return {
    label: `${owner}/${repo}@${ref.trim().slice(0, 12)}`,
    async readFile(repoPath: string): Promise<Uint8Array> {
      const res = await fetch(`${base}/${repoPath}`, { cache: "no-store" });
      if (!res.ok) {
        if (res.status === 404 && repoPath === "format.json") {
          throw new Error(
            "Repository or format.json not found (HTTP 404). If the repo is private, add a read-only GitHub token under options or upload a local ZIP."
          );
        }
        throw new Error(`Failed to fetch ${repoPath} (HTTP ${res.status})`);
      }
      return new Uint8Array(await res.arrayBuffer());
    }
  };
}

export async function createPrivateGitHubSource(
  owner: string,
  repo: string,
  ref: string,
  token: string
): Promise<RepoSource> {
  const safeRef = encodeGitRef(ref);
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json"
  };

  const treeRes = await fetch(
    `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${safeRef}?recursive=1`,
    { headers, cache: "no-store" }
  );
  if (!treeRes.ok) {
    throw new Error(`Failed to load repository tree (HTTP ${treeRes.status})`);
  }
  const treeData = (await treeRes.json()) as {
    truncated?: boolean;
    tree?: Array<{ path: string; type: string; sha: string }>;
  };
  if (treeData.truncated) {
    throw new Error(
      "Repository tree was truncated by GitHub API. Download the repository ZIP from GitHub and use the Local ZIP tab instead."
    );
  }
  if (!Array.isArray(treeData.tree)) {
    throw new Error("Unexpected GitHub tree response");
  }

  const shaByPath = new Map<string, string>();
  for (const node of treeData.tree) {
    if (node.type === "blob" && typeof node.sha === "string" && /^[0-9a-f]{40}$/i.test(node.sha)) {
      shaByPath.set(node.path, node.sha);
    }
  }

  return {
    label: `${owner}/${repo}@${ref.trim().slice(0, 12)}`,
    async readFile(repoPath: string): Promise<Uint8Array> {
      const sha = shaByPath.get(repoPath);
      if (!sha) {
        throw new Error(`File not found in repository: ${repoPath}`);
      }
      const res = await fetch(
        `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/blobs/${sha}`,
        {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/vnd.github.raw+json"
          },
          cache: "no-store"
        }
      );
      if (!res.ok) {
        throw new Error(`Failed to fetch blob ${repoPath} (HTTP ${res.status})`);
      }
      return new Uint8Array(await res.arrayBuffer());
    }
  };
}

export function createMapRepoSource(label: string, files: Map<string, Uint8Array>): RepoSource {
  return {
    label,
    async readFile(repoPath: string): Promise<Uint8Array> {
      const data = files.get(repoPath);
      if (!data) {
        throw new Error(`Missing file in archive: ${repoPath}`);
      }
      return data;
    }
  };
}

export async function createZipRepoSource(file: File): Promise<RepoSource> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const map = readRepoZip(bytes);
  return createMapRepoSource(file.name, map);
}

export async function createDirectoryRepoSource(files: FileList): Promise<RepoSource> {
  const list = Array.from(files);
  const paths = list.map((f) => (f.webkitRelativePath || f.name).replace(/\\/g, "/").replace(/^\/+/, ""));

  let prefix = "";
  if (paths.length > 0) {
    const slash = paths[0]!.indexOf("/");
    if (slash > 0) {
      const candidate = paths[0]!.slice(0, slash + 1);
      if (paths.every((p) => p.startsWith(candidate))) {
        prefix = candidate;
      }
    }
  }

  const fileByPath = new Map<string, File>();
  for (let i = 0; i < list.length; i++) {
    const rel = prefix ? paths[i]!.slice(prefix.length) : paths[i]!;
    if (rel) {
      fileByPath.set(rel, list[i]!);
    }
  }

  return {
    label: prefix ? prefix.slice(0, -1) : "Local Folder",
    async readFile(repoPath: string): Promise<Uint8Array> {
      const f = fileByPath.get(repoPath);
      if (!f) {
        throw new Error(`Missing file in folder: ${repoPath}`);
      }
      return new Uint8Array(await f.arrayBuffer());
    }
  };
}

export async function fetchBlobChunks(
  source: RepoSource,
  blobIds: readonly string[]
): Promise<Uint8Array[]> {
  const chunks: Uint8Array[] = [];
  for (const id of blobIds) {
    chunks.push(await source.readFile(blobRepoPath(id)));
  }
  return chunks;
}
