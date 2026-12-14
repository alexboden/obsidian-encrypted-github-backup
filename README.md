# obsidian-encrypted-github-backup

Zero-trust encrypted backups for an Obsidian vault pushed to a Git repository (such as a public or private GitHub repo), paired with a minimal, 100% client-side web decryptor and a CLI recovery tool.

## How It Works

1. **Obsidian Plugin (`packages/plugin`)** — Scans your vault locally, derives keys from your passphrase (Argon2id + HKDF), encrypts changed files and the path manifest client-side (AES-256-GCM), and uploads only ciphertext blobs to your Docker server.
2. **Docker Server (`packages/server`)** — Receives encrypted blobs and `manifest.enc`, updates a local Git mirror, prunes removed blobs, commits with a generic timestamp message, and pushes to GitHub. It never sees plaintext notes, filenames, or your passphrase. It also serves the static web decryptor at `/`.
3. **Web Decryptor (`packages/web`)** — Pure front-end utility (hosted by the Docker container or any static host / GitHub Pages). Point it at this server, a GitHub repo URL, or a local `.zip`/folder, enter your passphrase, and it decrypts, verifies integrity, and downloads your full vault as a `.zip` (no untrusted note HTML is ever rendered in the browser).
4. **CLI (`packages/cli`)** — Terminal tool for verifying backup integrity or restoring a cloned repository directly to disk or `.zip`.

## Encryption & Repository Layout

- **KDF:** Argon2id (64 MiB, 3 iterations, per-repo 32-byte salt) wraps a random 256-bit root key stored in `format.json`.
- **Subkeys (HKDF-SHA256):**
  - `indexKey` computes deterministic `HMAC-SHA256(indexKey, path || 0x00 || plaintextSha256)` blob IDs so unchanged files are deduplicated across devices without leaking filenames or hashes.
  - `manifestKey` encrypts the gzipped file index (`manifest.enc`) with AES-256-GCM.
  - Per-blob keys encrypt each file (chunked at 20 MiB to stay under GitHub limits) with AES-256-GCM and AAD bound to `blobId`.
- **What GitHub sees:** Only `format.json`, `manifest.enc`, `blobs/<xx>/<id>.enc`, and `backup: <ISO-8601>` commits.

## Quick Start

### 1. Build Everything & Run Tests

```bash
npm install
npm run build
npm test
```

### 2. Interactive Setup (SSH Deploy Key + Random Secrets)

Run the guided setup command:

```bash
npm run setup
```

This will:
- Ask for your GitHub repository (`owner/repo` or URL) and branch.
- Generate an Ed25519 SSH deploy keypair in `secrets/deploy_key` (`0600`) and `secrets/deploy_key.pub`.
- Pick a strong random **Vault Passphrase** (150 bits of entropy, or lets you enter your own) and a random **`API_TOKEN`**.
- Write `.env` (`0600`) configured for SSH deploy key auth (your Vault Passphrase is **never** written to `.env` or sent to the server).
- Step through copying the **SSH public key** (for GitHub → Settings → Deploy keys, with **Allow write access** checked), your **Vault Passphrase** (for your password manager & Obsidian), and your **API Token** directly to your clipboard.

Then start the Docker server:

```bash
docker compose up -d --build
```

- Backup API: `http://127.0.0.1:8080/api/v1/*` (health check at `/api/v1/health`)
- Minimal Web Decryptor UI: `http://127.0.0.1:8080/`

### 3. Install the Obsidian Plugin

Copy `packages/plugin/manifest.json` and the built `packages/plugin/main.js` into your vault:

```text
<your-vault>/.obsidian/plugins/encrypted-github-backup/
├── manifest.json
└── main.js
```

Enable **Encrypted GitHub Backup** in Obsidian Community Plugins, then configure your server URL, API token, and a strong vault passphrase. (Store your passphrase in a password manager — it cannot be recovered.)

### 4. Restore

- **In the browser:** Open the web UI (`/` on your Docker server, or deploy `packages/web/dist` to GitHub Pages), pick **This Server**, **GitHub Repo**, or **Local ZIP / Folder**, enter your passphrase, and click **Decrypt & Download Vault (.zip)**.
- **In the terminal:**

```bash
git clone https://github.com/your-user/your-vault-backup.git /tmp/vault-backup
VAULT_PASSPHRASE="your-passphrase" node packages/cli/dist/index.js verify --repo /tmp/vault-backup
VAULT_PASSPHRASE="your-passphrase" node packages/cli/dist/index.js restore --repo /tmp/vault-backup --out ./restored-vault
```
