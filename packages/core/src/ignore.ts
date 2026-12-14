export function defaultIgnorePatterns(configDir = ".obsidian"): string[] {
  const cleanDir = configDir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "") || ".obsidian";
  return [
    `${cleanDir}/workspace.json`,
    `${cleanDir}/workspace-mobile.json`,
    `${cleanDir}/cache/**`,
    ".trash/**",
    ".git/**",
    ".DS_Store",
    "Thumbs.db"
  ];
}

export const DEFAULT_IGNORE_PATTERNS = [
  ".obsidian/workspace.json",
  ".obsidian/workspace-mobile.json",
  ".obsidian/cache/**",
  ".trash/**",
  ".git/**",
  ".DS_Store",
  "Thumbs.db"
] as const;

/**
 * Linear-time wildcard matcher for a single path segment (`*` and `?`), immune to ReDoS.
 */
function matchSegment(pattern: string, text: string): boolean {
  let pi = 0;
  let ti = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (ti < text.length) {
    if (pi < pattern.length && (pattern[pi] === "?" || pattern[pi] === text[ti])) {
      pi += 1;
      ti += 1;
    } else if (pi < pattern.length && pattern[pi] === "*") {
      starIdx = pi;
      matchIdx = ti;
      pi += 1;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      ti = matchIdx;
    } else {
      return false;
    }
  }

  while (pi < pattern.length && pattern[pi] === "*") {
    pi += 1;
  }
  return pi === pattern.length;
}

/**
 * Deterministic polynomial-time segment matcher supporting `**`, `*`, and `?` (no RegExp ReDoS).
 */
function matchSegments(patSegs: readonly string[], pathSegs: readonly string[]): boolean {
  const m = patSegs.length;
  const n = pathSegs.length;
  let prev = new Uint8Array(n + 1);
  prev[0] = 1;

  for (let i = 1; i <= m; i++) {
    const curr = new Uint8Array(n + 1);
    const pat = patSegs[i - 1]!;
    if (pat === "**") {
      curr[0] = prev[0]!;
      for (let j = 1; j <= n; j++) {
        curr[j] = prev[j]! || curr[j - 1]! ? 1 : 0;
      }
    } else {
      for (let j = 1; j <= n; j++) {
        if (prev[j - 1] && matchSegment(pat, pathSegs[j - 1]!)) {
          curr[j] = 1;
        }
      }
    }
    prev = curr;
  }

  return prev[n] === 1;
}

interface CompiledRule {
  segments: string[];
  basenameOnly: boolean;
}

function collapseSegmentStars(seg: string): string {
  if (seg === "**") return "**";
  // Collapse runs of `*` inside a single path segment (e.g. `***` -> `*`)
  return seg.replace(/\*+/g, "*");
}

function compileRule(raw: string): CompiledRule | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.startsWith("#")) return null;

  const noLead = trimmed.replace(/^\/+/, "");
  if (noLead.length === 0) return null;

  const isDirOnly = noLead.endsWith("/");
  const clean = isDirOnly ? noLead.slice(0, -1) : noLead;
  if (clean.length === 0) return null;

  const rawSegs = clean.split("/").filter(Boolean).map(collapseSegmentStars);
  if (rawSegs.length === 0) return null;

  const hasInternalSlash = rawSegs.length > 1;
  const basenameOnly = !hasInternalSlash && !isDirOnly && rawSegs[0] !== "**";

  const segments: string[] = [];
  if (isDirOnly && !hasInternalSlash) {
    segments.push("**");
  }
  for (const seg of rawSegs) {
    if (seg === "**" && segments[segments.length - 1] === "**") continue;
    segments.push(seg);
  }
  if (isDirOnly && segments[segments.length - 1] !== "**") {
    segments.push("**");
  }

  return { segments, basenameOnly };
}

export interface IgnoreMatcher {
  isIgnored(vaultPath: string): boolean;
}

export function createIgnoreMatcher(patterns: readonly string[]): IgnoreMatcher {
  const rules: CompiledRule[] = [];
  for (const raw of patterns) {
    const rule = compileRule(raw);
    if (rule) rules.push(rule);
  }

  return {
    isIgnored(vaultPath: string): boolean {
      const normalized = vaultPath.replace(/\\/g, "/").replace(/^\/+/, "");
      if (!normalized) return false;
      const pathSegs = normalized.split("/").filter(Boolean);
      const basename = pathSegs[pathSegs.length - 1] ?? "";

      for (const rule of rules) {
        if (rule.basenameOnly) {
          if (matchSegment(rule.segments[0]!, basename)) return true;
        } else if (matchSegments(rule.segments, pathSegs)) {
          return true;
        }
      }
      return false;
    }
  };
}
