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
  createServerRepoSource,
  createZipRepoSource,
  fetchBlobChunks,
  listGitHubCommits,
  listServerCommits,
  parseGitHubInput,
  probeLocalServer,
  type CommitSummary,
  type RepoSource
} from "./sources.js";

const decoder = new TextDecoder();
const appEl = document.getElementById("app")!;

type Mode = "server" | "github" | "local";

let serverAvailable = false;
let userInteracted = false;
let mode: Mode = "github";
let serverRefInput = "HEAD";
let serverCommits: CommitSummary[] = [];
let githubInput = "";
let refInput = "main";
let commits: CommitSummary[] = [];
let localSource: RepoSource | null = null;
let busy = false;
let historySeq = 0;
let progressText = "";
let statusMessage: string | null = null;
let errorMessage: string | null = null;

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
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
  // Blob synchronously copies bytes; zeroize JS buffer immediately.
  copy.fill(0);
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => {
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
    container.innerHTML = "";
    return;
  }
  container.innerHTML = `
    <div class="field">
      <label for="${selectId}">Pick snapshot</label>
      <select id="${selectId}">
        ${list
          .map(
            (c) =>
              `<option value="${escapeHtml(c.sha)}" ${c.sha === currentRef ? "selected" : ""}>${escapeHtml(c.date.slice(0, 16).replace("T", " "))} · ${escapeHtml(c.sha.slice(0, 7))}</option>`
          )
          .join("")}
      </select>
    </div>
  `;
  const sel = document.getElementById(selectId) as HTMLSelectElement | null;
  sel?.addEventListener("change", () => {
    onPick(sel.value);
    const refEl = document.getElementById(refInputId) as HTMLInputElement | null;
    if (refEl) refEl.value = sel.value;
  });
}

async function handleDecryptAndDownload(params: {
  passphrase: string;
  serverToken: string;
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
    if (mode === "server") {
      if (!params.serverToken) {
        throw new Error("Enter the server API token");
      }
      source = await createServerRepoSource(params.serverToken, serverRefInput);
    } else if (mode === "github") {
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
    keys = await unlockVault(params.passphrase, format);

    setProgress("Decrypting manifest…");
    const manifestBytes = await source.readFile("manifest.enc");
    const manifest = await decryptManifest(keys, manifestBytes);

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
        const entry = queue.shift()!;
        try {
          const chunks = await fetchBlobChunks(source, entry.blobs);
          const data = await decryptFileBlobs(keys!, entry, chunks);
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

    // Wait for ALL workers to settle before zeroizing buffers so no in-flight worker leaks plaintext.
    const settled = await Promise.allSettled(workers);
    const firstFailure = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (firstFailure) {
      throw firstFailure.reason;
    }

    setProgress("Building ZIP…");
    zipBytes = createVaultZip(outFiles);
    // Wipe decrypted file buffers immediately once ZIP is built.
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
  appEl.innerHTML = `
    <div class="wrap">
      <div class="card">
        <h1>Vault Decryptor</h1>
        <p class="subtitle">Decrypt and download your encrypted Obsidian backup as a .zip.</p>

        <div class="tabs">
          ${
            serverAvailable
              ? `<button type="button" class="tab ${mode === "server" ? "active" : ""}" id="tab-server" ${busy ? "disabled" : ""}>This Server</button>`
              : ""
          }
          <button type="button" class="tab ${mode === "github" ? "active" : ""}" id="tab-github" ${busy ? "disabled" : ""}>GitHub Repo</button>
          <button type="button" class="tab ${mode === "local" ? "active" : ""}" id="tab-local" ${busy ? "disabled" : ""}>Local ZIP / Folder</button>
        </div>

        <form id="decrypt-form">
          ${
            mode === "server"
              ? `
            <div class="field">
              <label for="server-token-input">Server API token</label>
              <input id="server-token-input" type="password" placeholder="API_TOKEN from setup" autocomplete="off" ${busy ? "disabled" : ""} required />
            </div>

            <details class="advanced" ${serverCommits.length > 0 ? "open" : ""}>
              <summary>Snapshot history (optional)</summary>
              <div class="field">
                <div class="row">
                  <input id="server-ref-input" type="text" value="${escapeHtml(serverRefInput)}" placeholder="HEAD" autocomplete="off" spellcheck="false" ${busy ? "disabled" : ""} />
                  <button type="button" id="load-server-commits-btn" ${busy ? "disabled" : ""}>History</button>
                </div>
              </div>
              <div id="server-commits-slot"></div>
            </details>
          `
              : mode === "github"
                ? `
            <div class="field">
              <label for="repo-input">Repository URL or owner/repo</label>
              <input id="repo-input" type="text" placeholder="https://github.com/user/vault-backup" value="${escapeHtml(githubInput)}" autocomplete="off" spellcheck="false" ${busy ? "disabled" : ""} required />
            </div>

            <details class="advanced" ${commits.length > 0 ? "open" : ""}>
              <summary>Branch, commit, or private repo</summary>
              <div class="field">
                <label for="ref-input">Branch or commit SHA</label>
                <div class="row">
                  <input id="ref-input" type="text" value="${escapeHtml(refInput)}" placeholder="main" autocomplete="off" spellcheck="false" ${busy ? "disabled" : ""} />
                  <button type="button" id="load-commits-btn" ${busy ? "disabled" : ""}>History</button>
                </div>
              </div>
              <div id="github-commits-slot"></div>
              <div class="field">
                <label for="pat-input">GitHub token (optional, private repos only)</label>
                <input id="pat-input" type="password" placeholder="github_pat_…" autocomplete="off" ${busy ? "disabled" : ""} />
              </div>
            </details>
          `
                : `
            <div class="field">
              <label>Choose backup archive or cloned directory</label>
              <div class="file-buttons">
                <label>
                  Select .zip
                  <input id="zip-input" type="file" accept=".zip,application/zip" ${busy ? "disabled" : ""} />
                </label>
                <label>
                  Select folder
                  <input id="dir-input" type="file" webkitdirectory directory multiple ${busy ? "disabled" : ""} />
                </label>
              </div>
              ${localSource ? `<div class="picked-label">${escapeHtml(localSource.label)}</div>` : ""}
            </div>
          `
          }

          <div class="field">
            <label for="pass-input">Vault passphrase</label>
            <input id="pass-input" type="password" placeholder="Enter vault passphrase" autocomplete="off" ${busy ? "disabled" : ""} required />
          </div>

          <button type="submit" class="primary" id="submit-btn" ${busy ? "disabled" : ""}>
            ${escapeHtml(busy ? progressText || "Decrypting…" : "Decrypt & Download Vault (.zip)")}
          </button>

          <div class="status" id="status-msg" role="status" ${statusMessage ? "" : "hidden"}>${escapeHtml(statusMessage ?? "")}</div>
          <div class="error" id="error-msg" role="alert" ${errorMessage ? "" : "hidden"}>${escapeHtml(errorMessage ?? "")}</div>
        </form>

        <p class="footnote">Decryption and integrity verification run locally in your browser. Passphrases and tokens are cleared immediately after download.</p>
      </div>
    </div>
  `;

  if (mode === "server" && serverCommits.length > 0) {
    updateCommitSelectInPlace(
      "server-commits-slot",
      "server-commit-select",
      "server-ref-input",
      serverCommits,
      serverRefInput,
      (sha) => {
        serverRefInput = sha;
      }
    );
  }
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

  const switchTab = (next: Mode) => {
    if (busy) return;
    userInteracted = true;
    historySeq += 1;
    mode = next;
    errorMessage = null;
    statusMessage = null;
    render();
  };

  document.getElementById("tab-server")?.addEventListener("click", () => switchTab("server"));
  document.getElementById("tab-github")?.addEventListener("click", () => switchTab("github"));
  document.getElementById("tab-local")?.addEventListener("click", () => switchTab("local"));

  const form = document.getElementById("decrypt-form") as HTMLFormElement | null;
  form?.addEventListener("input", () => {
    userInteracted = true;
  });

  const serverRefEl = document.getElementById("server-ref-input") as HTMLInputElement | null;
  serverRefEl?.addEventListener("input", () => {
    serverRefInput = serverRefEl.value;
  });

  const loadServerBtn = document.getElementById("load-server-commits-btn") as HTMLButtonElement | null;
  loadServerBtn?.addEventListener("click", async () => {
    if (busy) return;
    userInteracted = true;
    const reqSeq = ++historySeq;
    errorMessage = null;
    updateMessagesInPlace();
    loadServerBtn.disabled = true;
    try {
      const tokenEl = document.getElementById("server-token-input") as HTMLInputElement | null;
      const apiToken = tokenEl?.value.trim() ?? "";
      if (!apiToken) throw new Error("Enter the server API token first");
      const fetched = await listServerCommits(apiToken);
      if (reqSeq !== historySeq || mode !== "server") return;
      serverCommits = fetched;
      if (serverCommits[0]) {
        serverRefInput = serverCommits[0].sha;
        if (serverRefEl) serverRefEl.value = serverRefInput;
      }
      // Update commit dropdown in-place without wiping token/passphrase inputs.
      updateCommitSelectInPlace(
        "server-commits-slot",
        "server-commit-select",
        "server-ref-input",
        serverCommits,
        serverRefInput,
        (sha) => {
          serverRefInput = sha;
        }
      );
    } catch (err) {
      if (reqSeq !== historySeq) return;
      errorMessage = err instanceof Error ? err.message : String(err);
      updateMessagesInPlace();
    } finally {
      loadServerBtn.disabled = busy;
    }
  });

  const repoEl = document.getElementById("repo-input") as HTMLInputElement | null;
  repoEl?.addEventListener("input", () => {
    githubInput = repoEl.value;
  });

  const refEl = document.getElementById("ref-input") as HTMLInputElement | null;
  refEl?.addEventListener("input", () => {
    refInput = refEl.value;
  });

  const loadGhBtn = document.getElementById("load-commits-btn") as HTMLButtonElement | null;
  loadGhBtn?.addEventListener("click", async () => {
    if (busy) return;
    userInteracted = true;
    const reqSeq = ++historySeq;
    errorMessage = null;
    updateMessagesInPlace();
    loadGhBtn.disabled = true;
    try {
      const patEl = document.getElementById("pat-input") as HTMLInputElement | null;
      const parsed = parseGitHubInput(githubInput);
      const branchRef = refInput.trim() || parsed.ref || undefined;
      const fetched = await listGitHubCommits(
        parsed.owner,
        parsed.repo,
        patEl?.value.trim() || undefined,
        branchRef
      );
      if (reqSeq !== historySeq || mode !== "github") return;
      commits = fetched;
      if (commits[0]) {
        refInput = commits[0].sha;
        if (refEl) refEl.value = refInput;
      }
      // Update commit dropdown in-place without wiping PAT/passphrase inputs.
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
  });

  const zipInput = document.getElementById("zip-input") as HTMLInputElement | null;
  zipInput?.addEventListener("change", async () => {
    if (busy) return;
    userInteracted = true;
    const file = zipInput.files?.[0];
    if (!file) return;
    try {
      localSource = await createZipRepoSource(file);
      errorMessage = null;
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
    }
    render();
  });

  const dirInput = document.getElementById("dir-input") as HTMLInputElement | null;
  dirInput?.addEventListener("change", async () => {
    if (busy) return;
    userInteracted = true;
    if (!dirInput.files || dirInput.files.length === 0) return;
    try {
      localSource = await createDirectoryRepoSource(dirInput.files);
      errorMessage = null;
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : String(err);
    }
    render();
  });

  form?.addEventListener("submit", (e) => {
    e.preventDefault();
    if (busy) return;
    userInteracted = true;
    const passEl = document.getElementById("pass-input") as HTMLInputElement;
    const serverTokEl = document.getElementById("server-token-input") as HTMLInputElement | null;
    const patEl = document.getElementById("pat-input") as HTMLInputElement | null;

    const passphrase = passEl.value;
    const serverToken = serverTokEl?.value.trim() ?? "";
    const githubToken = patEl?.value.trim() ?? "";

    passEl.value = "";
    if (serverTokEl) serverTokEl.value = "";
    if (patEl) patEl.value = "";

    void handleDecryptAndDownload({ passphrase, serverToken, githubToken });
  });
}

render();
void probeLocalServer().then((status) => {
  if (status.available && !busy) {
    serverAvailable = true;
    if (!userInteracted) {
      mode = "server";
      render();
    } else {
      // Only show the tab without clobbering user's active inputs.
      const tabs = document.querySelector(".tabs");
      if (tabs && !document.getElementById("tab-server")) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "tab";
        btn.id = "tab-server";
        btn.textContent = "This Server";
        btn.addEventListener("click", () => {
          if (busy) return;
          mode = "server";
          errorMessage = null;
          statusMessage = null;
          render();
        });
        tabs.prepend(btn);
      }
    }
  }
});
