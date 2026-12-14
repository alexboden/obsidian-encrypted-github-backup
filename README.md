# Encrypted GitHub Backup

Zero-trust, client-side encrypted backups for an Obsidian vault pushed to a Git repository (public or private on GitHub), paired with a self-hosted Docker Git/UI server, a minimal browser-only `.zip` decryptor, and a terminal recovery CLI.

## Architecture

1. **Obsidian Plugin (`packages/plugin`)** — Works on desktop and mobile (`isDesktopOnly: false`). Scans your vault locally, derives keys from your passphrase (`Argon2id` + `HKDF-SHA256`), encrypts changed files and the path manifest client-side (`AES-256-GCM`), and uploads only ciphertext blobs to your self-hosted Docker server.
2. **Docker Server (`packages/server`)** — Receives encrypted blobs and `manifest.enc`, updates a local Git mirror, prunes removed blobs, commits with a generic timestamp message, and pushes to GitHub over SSH (pinned host keys) or HTTPS. It never sees plaintext notes, filenames, or your passphrase. It also serves the minimal web decryptor at `/`.
3. **Web Decryptor (`packages/web`)** — Pure front-end utility (~20 kB gzipped) hosted by the Docker server or any static host. Decrypts, verifies integrity (AES-GCM + SHA-256), and downloads your vault as a `.zip` directly in your browser — never rendering untrusted note HTML.
4. **CLI (`packages/cli`)** — Guided `setup` command plus `verify`, `restore`, and `restore-zip` commands for terminal disaster recovery.

---

## Setup Guide

### Step 1 — Create an empty backup repository on GitHub

Create a new empty repository on GitHub (private or public, e.g. `your-user/vault-backup`). Everything stored in it is encrypted (`format.json`, `manifest.enc`, and opaque `blobs/<xx>/<hex>.enc`).

### Step 2 — Run the guided server setup

```bash
git clone https://github.com/alexboden/obsidian-encrypted-github-backup.git
cd obsidian-encrypted-github-backup
npm install
npm run setup
```

`npm run setup` will:
- Ask for your backup GitHub repository (`owner/repo` or URL) and branch (`main`).
- Generate an Ed25519 SSH deploy keypair in `secrets/deploy_key` (`0600`) and `secrets/deploy_key.pub`.
- Write GitHub's official pinned SSH host keys to `secrets/known_hosts`.
- Generate a strong random **Vault Passphrase** (~148 bits of entropy, or lets you enter your own hidden passphrase) and a random 256-bit **`API_TOKEN`**.
- Write `.env` (`0600`) configured for SSH deploy key auth — your **Vault Passphrase is never written to `.env` or sent to the server**.

Add the printed SSH public key to your backup repository under **GitHub → Settings → Deploy keys → Add deploy key** and check **Allow write access**. Save your Vault Passphrase in a password manager.

### Step 3 — Start the Docker server

```bash
docker compose up -d
```

Verify it is healthy:

```bash
curl -sS http://127.0.0.1:8080/api/v1/health
# {"ok":true,"initialized":false}
```

For remote/mobile access, put the container behind a TLS reverse proxy (such as Caddy over Tailscale) so Obsidian connects over `https://`.

### Step 4 — Install & configure the Obsidian plugin (Desktop & Mobile)

#### Option A: Install via BRAT (recommended for desktop + mobile auto-updates)
1. Install **BRAT** (*Beta Reviewers Auto-update Tester*) from Obsidian's Community Plugins store.
2. Open **Settings → BRAT → Add Beta plugin**.
3. Enter `alexboden/obsidian-encrypted-github-backup` and click **Add Plugin**.
4. Enable **Encrypted GitHub Backup** under **Settings → Community plugins**.

#### Option B: Manual install from GitHub Releases
Download `manifest.json`, `main.js`, and `styles.css` from the [latest GitHub Release](https://github.com/alexboden/obsidian-encrypted-github-backup/releases/latest) into:

```text
<your-vault>/.obsidian/plugins/encrypted-github-backup/
├── manifest.json
├── main.js
└── styles.css
```

Then open **Settings → Encrypted GitHub Backup** and enter:
- **Backup server URL:** `https://your-backup-host` (or `http://127.0.0.1:8080` locally)
- **API token:** `API_TOKEN` from `.env`
- **Vault passphrase:** your Vault Passphrase from Step 2

Click **Test connection**, then **Back up now** (or click the upload-cloud ribbon icon).

---

## Restoring a Backup

### In the browser
Open `/` on your Docker server (or open a static deployment of `packages/web/dist`):
- **This Server:** Enter your Server API token and Vault passphrase → **Decrypt & Download Vault (.zip)** (works with private GitHub repos with no GitHub PAT).
- **GitHub Repo:** Enter `owner/repo` (plus an optional read-only GitHub PAT for private repos) and your Vault passphrase.
- **Local ZIP / Folder:** Select a GitHub "Download ZIP" or cloned folder for 100% offline browser recovery.

### In the terminal
```bash
git clone git@github.com:your-user/vault-backup.git /tmp/vault-backup
npm run build -w @oegb/core && npm run build -w @oegb/cli
node packages/cli/dist/index.js verify --repo /tmp/vault-backup
node packages/cli/dist/index.js restore --repo /tmp/vault-backup --out ./restored-vault
```

---

## Encryption & Security Design

- **Key Derivation:** `Argon2id` (64 MiB memory, 3 iterations, 32-byte per-repo salt) wraps a random 256-bit `vaultRootKey` stored in `format.json`.
- **Subkeys (`HKDF-SHA256`):**
  - `indexKey`: derives deterministic `HMAC-SHA256(indexKey, path || 0x00 || plaintextSha256)` blob IDs for stateless cross-device deduplication without leaking filenames or content hashes.
  - `manifestKey`: encrypts the gzipped file manifest (`manifest.enc`) using `AES-256-GCM`.
  - Per-blob keys: encrypt each file (chunked at 20 MiB to stay under GitHub file limits) with `AES-256-GCM` and AAD bound to `blobId`.
- **Format Pinning:** After the first backup, the plugin pins the SHA-256 fingerprint of `format.json` locally and refuses silent server resets or format substitution.

## Network Usage & Privacy Disclosure

- This plugin connects **only** to the self-hosted backup server URL you configure in settings. It includes no telemetry, analytics, or default third-party endpoints.
- All note contents, attachments, filenames, and folder paths are encrypted locally inside Obsidian before transmission.
- Your configured `apiToken` and `passphrase` are saved locally in the plugin's `data.json` so scheduled backups can run unattended. This plugin always excludes its own directory from backups, but you should avoid syncing `.obsidian/plugins/` to untrusted cloud services.
- Plaintext `http://` is blocked for non-loopback hosts unless explicitly enabled in settings.

## Development

```bash
npm install
npm run build
npm run typecheck
npm test
```

## License

[MIT](LICENSE)
