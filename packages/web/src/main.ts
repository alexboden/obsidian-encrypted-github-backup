import "./style.css";
import {
  createVaultZip,
  decryptFileBlobs,
  decryptManifest,
  parseVaultFormat,
  unlockVault,
  zeroizeKeys,
  type VaultKeys
} from "@oegb/core";
import {
  createDirectoryRepoSource,
  createPrivateGitHubSource,
  createPublicGitHubSource,
  createZipRepoSource,
  fetchBlobChunks,
  listGitHubCommits,
  parseGitHubInput,
  type CommitSummary,
  type RepoSource
} from "./sources.js";

const decoder = new TextDecoder();
const appEl = document.getElementById("app")!;

type Mode = "github" | "local";

let mode: Mode = "github";
let githubInput = "";
let refInput = "main";
let commits: CommitSummary[] = [];
let localSource: RepoSource | null = null;
let busy = false;
let historySeq = 0;
let progressText = "";
let statusMessage: string | null = null;
let errorMessage: string | null = null;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Record<string, string | boolean>,
  ...children: Array<Node | string>
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === false) continue;
      if (v === true) {
        node.setAttribute(k, "");
      } else {
        node.setAttribute(k, v);
      }
    }
  }
  for (const child of children) {
    node.append(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return node;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function triggerDownload(bytes: Uint8Array, filename: string): void {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  const blob = new Blob([copy], { type: "application/zip" });
  copy.fill(0);
  const url = URL.createObjectURL(blob);
  const a = el("a", { href: url, download: filename });
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 60_000);
}

function setProgress(text: string): void {
  progressText = text;
  const btn = document.getElementById("submit-btn");
  if (btn) btn.textContent = text;
}

function updateMessagesInPlace(): void {
  const statusEl = document.getElementById("status-msg");
  const errEl = document.getElementById("error-msg");
  if (statusEl) {
    statusEl.textContent = statusMessage ?? "";
    statusEl.hidden = !statusMessage;
  }
  if (errEl) {
    errEl.textContent = errorMessage ?? "";
    errEl.hidden = !errorMessage;
  }
}

function updateCommitSelectInPlace(
  containerId: string,
  selectId: string,
  refInputId: string,
  list: CommitSummary[],
  currentRef: string,
  onPick: (sha: string) => void
): void {
  const container = document.getElementById(containerId);
  if (!container) return;
  if (list.length === 0) {
    container.replaceChildren();
    return;
  }

  const sel = el("select", { id: selectId });
  for (const c of list) {
    const labelText = `${c.date.slice(0, 16).replace("T", " ")} · ${c.sha.slice(0, 7)}`;
    const opt = el("option", { value: c.sha }, labelText);
    opt.selected = c.sha === currentRef;
    sel.append(opt);
  }
  sel.addEventListener("change", () => {
    onPick(sel.value);
    const refEl = document.getElementById(refInputId) as HTMLInputElement | null;
    if (refEl) refEl.value = sel.value;
  });

  const field = el("div", { class: "field" }, el("label", { for: selectId }, "Pick snapshot"), sel);
  container.replaceChildren(field);
}

async function handleDecryptAndDownload(params: {
  passphrase: string;
  githubToken: string;
}): Promise<void> {
  if (busy) return;
  errorMessage = null;
  statusMessage = null;
  busy = true;
  progressText = "Connecting…";
  render();

  let keys: VaultKeys | null = null;
  let zipBytes: Uint8Array | null = null;
  const decryptedBuffers: Uint8Array[] = [];

  try {
    let source: RepoSource;
    if (mode === "github") {
      const parsed = parseGitHubInput(githubInput);
      const ref = refInput.trim() || parsed.ref || "main";
      if (params.githubToken) {
        source = await createPrivateGitHubSource(parsed.owner, parsed.repo, ref, params.githubToken);
      } else {
        source = createPublicGitHubSource(parsed.owner, parsed.repo, ref);
      }
    } else {
      if (!localSource) {
        throw new Error("Select a repository .zip file or folder first");
      }
      source = localSource;
    }

    setProgress("Reading format.json…");
    const formatRaw = await source.readFile("format.json");
    const format = parseVaultFormat(JSON.parse(decoder.decode(formatRaw)));

    setProgress("Deriving key…");
    const activeKeys = await unlockVault(params.passphrase, format);
    keys = activeKeys;

    setProgress("Decrypting manifest…");
    const manifestBytes = await source.readFile("manifest.enc");
    const manifest = await decryptManifest(activeKeys, manifestBytes);

    const total = manifest.files.length;
    let completed = 0;
    let totalBytes = 0;
    const outFiles: Array<{ path: string; data: Uint8Array; mtime: number }> = [];
    const queue = [...manifest.files];
    const concurrency = 6;
    let cancelled = false;

    setProgress(`Decrypting 0/${total}…`);
    const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      while (!cancelled && queue.length > 0) {
        const entry = queue.shift();
        if (!entry) break;
        try {
          const chunks = await fetchBlobChunks(source, entry.blobs);
          const data = await decryptFileBlobs(activeKeys, entry, chunks);
          if (cancelled) {
            data.fill(0);
            return;
          }
          decryptedBuffers.push(data);
          outFiles.push({ path: entry.path, data, mtime: entry.mtime });
          totalBytes += data.byteLength;
          completed += 1;
          setProgress(`Decrypting ${completed}/${total}…`);
        } catch (err) {
          cancelled = true;
          throw err;
        }
      }
    });

    const settled = await Promise.allSettled(workers);
    const firstFailure = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (firstFailure) {
      throw firstFailure.reason;
    }

    setProgress("Building ZIP…");
    zipBytes = createVaultZip(outFiles);
    for (const buf of decryptedBuffers) {
      buf.fill(0);
    }
    decryptedBuffers.length = 0;

    const safeName =
      (manifest.vaultName || "vault")
        .replace(/[^a-zA-Z0-9_-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 64) || "vault";
    const rawDate = manifest.createdAt.slice(0, 10);
    const dateSlug = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : "backup";
    triggerDownload(zipBytes, `${safeName}-${dateSlug}.zip`);

    statusMessage = `Verified & downloaded ${total} files (${formatBytes(totalBytes)}) from ${manifest.vaultName || "vault"} (${manifest.createdAt.slice(0, 16).replace("T", " ")}).`;
  } catch (err) {
    errorMessage = err instanceof Error ? err.message : String(err);
  } finally {
    if (keys) zeroizeKeys(keys);
    if (zipBytes) zipBytes.fill(0);
    for (const buf of decryptedBuffers) {
      buf.fill(0);
    }
    busy = false;
    progressText = "";
    render();
  }
}

function render(): void {
  const nav = el(
    "nav",
    { class: "site-nav", "aria-label": "Pages" },
    el("a", { href: "./", class: "active", "aria-current": "page" }, "Extract"),
    el("a", { href: "./setup/" }, "Setup")
  );

  const header = el(
    "header",
    undefined,
    el("h1", { id: "page-title" }, "Extract Vault"),
    el("p", { class: "subtitle" }, "Decrypt and download your encrypted Obsidian backup as a .zip.")
  );

  const tabGithub = el(
    "button",
    {
      type: "button",
      class: `tab${mode === "github" ? " active" : ""}`,
      id: "tab-github",
      role: "tab",
      "aria-selected": mode === "github" ? "true" : "false",
      disabled: busy
    },
    "GitHub Repo"
  );
  const tabLocal = el(
    "button",
    {
      type: "button",
      class: `tab${mode === "local" ? " active" : ""}`,
      id: "tab-local",
      role: "tab",
      "aria-selected": mode === "local" ? "true" : "false",
      disabled: busy
    },
    "Local ZIP / Folder"
  );

  const switchTab = (next: Mode) => {
    if (busy) return;
    historySeq += 1;
    mode = next;
    errorMessage = null;
    statusMessage = null;
    render();
  };
  tabGithub.addEventListener("click", () => switchTab("github"));
  tabLocal.addEventListener("click", () => switchTab("local"));

  const sourceField = el(
    "div",
    { class: "field" },
    el("span", { class: "label" }, "Backup source"),
    el("div", { class: "tabs", role: "tablist", "aria-label": "Backup source" }, tabGithub, tabLocal)
  );

  const form = el("form", { id: "decrypt-form" });
  let patEl: HTMLInputElement | null = null;

  if (mode === "github") {
    const repoEl = el("input", {
      id: "repo-input",
      type: "text",
      placeholder: "https://github.com/user/vault-backup",
      autocomplete: "off",
      spellcheck: "false",
      disabled: busy,
      required: true
    });
    repoEl.value = githubInput;
    repoEl.addEventListener("input", () => {
      githubInput = repoEl.value;
    });

    const refEl = el("input", {
      id: "ref-input",
      type: "text",
      placeholder: "main",
      autocomplete: "off",
      spellcheck: "false",
      disabled: busy
    });
    refEl.value = refInput;
    refEl.addEventListener("input", () => {
      refInput = refEl.value;
    });

    const loadGhBtn = el("button", { type: "button", id: "load-commits-btn", disabled: busy }, "History");
    patEl = el("input", {
      id: "pat-input",
      type: "password",
      placeholder: "github_pat_…",
      autocomplete: "off",
      disabled: busy
    });

    const currentPatEl = patEl;
    loadGhBtn.addEventListener("click", () => {
      if (busy) return;
      const reqSeq = ++historySeq;
      errorMessage = null;
      updateMessagesInPlace();
      loadGhBtn.disabled = true;
      void (async () => {
        try {
          const parsed = parseGitHubInput(githubInput);
          const branchRef = refInput.trim() || parsed.ref || undefined;
          const fetched = await listGitHubCommits(
            parsed.owner,
            parsed.repo,
            currentPatEl.value.trim() || undefined,
            branchRef
          );
          if (reqSeq !== historySeq || mode !== "github" || busy) return;
          commits = fetched;
          if (commits[0]) {
            refInput = commits[0].sha;
            refEl.value = refInput;
          }
          updateCommitSelectInPlace(
            "github-commits-slot",
            "commit-select",
            "ref-input",
            commits,
            refInput,
            (sha) => {
              refInput = sha;
            }
          );
        } catch (err) {
          if (reqSeq !== historySeq) return;
          errorMessage = err instanceof Error ? err.message : String(err);
          updateMessagesInPlace();
        } finally {
          loadGhBtn.disabled = busy;
        }
      })();
    });

    const details = el(
      "details",
      { class: "advanced", open: commits.length > 0 },
      el("summary", undefined, "Branch, commit history, or private repository"),
      el(
        "div",
        { class: "field" },
        el("label", { for: "ref-input" }, "Branch or commit SHA"),
        el("div", { class: "row" }, refEl, loadGhBtn)
      ),
      el("div", { id: "github-commits-slot" }),
      el(
        "div",
        { class: "field" },
        el("label", { for: "pat-input" }, "GitHub token (optional, private repos only)"),
        patEl
      )
    );

    form.append(
      el("div", { class: "field" }, el("label", { for: "repo-input" }, "Repository URL or owner/repo"), repoEl),
      details
    );
  } else {
    const zipInput = el("input", {
      id: "zip-input",
      type: "file",
      accept: ".zip,application/zip",
      disabled: busy
    });
    zipInput.addEventListener("change", () => {
      if (busy) return;
      const file = zipInput.files?.[0];
      if (!file) return;
      void (async () => {
        try {
          localSource = await createZipRepoSource(file);
          errorMessage = null;
        } catch (err) {
          errorMessage = err instanceof Error ? err.message : String(err);
        }
        render();
      })();
    });

    const dirInput = el("input", {
      id: "dir-input",
      type: "file",
      webkitdirectory: true,
      directory: true,
      multiple: true,
      disabled: busy
    });
    dirInput.addEventListener("change", () => {
      if (busy) return;
      if (!dirInput.files || dirInput.files.length === 0) return;
      const selectedFiles = dirInput.files;
      void (async () => {
        try {
          localSource = await createDirectoryRepoSource(selectedFiles);
          errorMessage = null;
        } catch (err) {
          errorMessage = err instanceof Error ? err.message : String(err);
        }
        render();
      })();
    });

    const localField = el(
      "div",
      { class: "field" },
      el("span", { class: "label" }, "Backup archive or cloned folder"),
      el(
        "div",
        { class: "file-buttons" },
        el("label", undefined, "Select .zip", zipInput),
        el("label", undefined, "Select folder", dirInput)
      )
    );
    if (localSource) {
      localField.append(el("div", { class: "picked-label" }, `Selected: ${localSource.label}`));
    }
    form.append(localField);
  }

  const passEl = el("input", {
    id: "pass-input",
    type: "password",
    placeholder: "Enter your vault passphrase",
    autocomplete: "off",
    disabled: busy,
    required: true
  });

  const submitBtn = el(
    "button",
    { type: "submit", class: "primary", id: "submit-btn", disabled: busy },
    busy ? progressText || "Decrypting…" : "Decrypt & Download Vault (.zip)"
  );

  const statusDiv = el(
    "div",
    { class: "status", id: "status-msg", role: "status", hidden: !statusMessage },
    statusMessage ?? ""
  );
  const errorDiv = el(
    "div",
    { class: "error", id: "error-msg", role: "alert", hidden: !errorMessage },
    errorMessage ?? ""
  );

  form.append(
    el("div", { class: "field" }, el("label", { for: "pass-input" }, "Vault passphrase"), passEl),
    submitBtn,
    statusDiv,
    errorDiv
  );

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    if (busy) return;
    historySeq += 1;
    const passphrase = passEl.value;
    const githubToken = patEl?.value.trim() ?? "";

    passEl.value = "";
    if (patEl) patEl.value = "";

    void handleDecryptAndDownload({ passphrase, githubToken });
  });

  const decryptorSection = el(
    "section",
    { class: "decryptor", "aria-labelledby": "page-title" },
    header,
    sourceField,
    form,
    el(
      "p",
      { class: "disclaimer" },
      "Decryption and integrity verification run locally in your browser. Passphrases and tokens are cleared immediately after download."
    )
  );

  const pipeline = el(
    "div",
    {
      class: "formula",
      "aria-label":
        "Decryption pipeline: Passphrase through Argon2id, HKDF-SHA256, and AES-256-GCM to vault zip"
    },
    el("span", undefined, "Passphrase"),
    el("span", { class: "arrow", "aria-hidden": "true" }, "→"),
    el("span", undefined, "Argon2id"),
    el("span", { class: "arrow", "aria-hidden": "true" }, "→"),
    el("span", undefined, "HKDF-SHA256"),
    el("span", { class: "arrow", "aria-hidden": "true" }, "→"),
    el("span", undefined, "AES-256-GCM"),
    el("span", { class: "arrow", "aria-hidden": "true" }, "→"),
    el("span", undefined, el("strong", undefined, "Vault .zip"))
  );

  const contextArticle = el(
    "article",
    { class: "context" },
    el("h2", undefined, "How decryption works"),
    el(
      "p",
      undefined,
      "Your vault is encrypted before it ever reaches GitHub, so the repository only contains ",
      el("code", undefined, "format.json"),
      ", an encrypted file manifest, and opaque ciphertext blobs. Nothing is sent to a backend server when you restore here."
    ),
    pipeline,
    el(
      "p",
      undefined,
      "Every file is authenticated with AES-GCM and verified against its SHA-256 hash before your browser packages the archive. Need to configure Obsidian backups first? Read the ",
      el("a", { href: "./setup/" }, "Setup guide"),
      ", install the ",
      el(
        "a",
        {
          href: "https://community.obsidian.md/plugins/encrypted-github-backup",
          rel: "noopener noreferrer"
        },
        "Obsidian plugin"
      ),
      ", use the offline ",
      el(
        "a",
        {
          href: "https://github.com/alexboden/obsidian-encrypted-github-backup-cli",
          rel: "noopener noreferrer"
        },
        "recovery CLI"
      ),
      ", or view the source on ",
      el(
        "a",
        {
          href: "https://github.com/alexboden/obsidian-encrypted-github-backup",
          rel: "noopener noreferrer"
        },
        "GitHub"
      ),
      "."
    )
  );

  appEl.replaceChildren(el("main", undefined, nav, decryptorSection, contextArticle));

  if (mode === "github" && commits.length > 0) {
    updateCommitSelectInPlace(
      "github-commits-slot",
      "commit-select",
      "ref-input",
      commits,
      refInput,
      (sha) => {
        refInput = sha;
      }
    );
  }
}

render();
