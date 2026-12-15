# Encrypted GitHub Backup

Zero-trust, client-side encrypted backups for your Obsidian vault pushed directly to a GitHub repository (no server required) — or optionally through a self-hosted Docker backup server — paired with a minimal browser-only `.zip` decryptor and a terminal recovery CLI.

All note contents, attachments, filenames, and folder paths are encrypted locally inside Obsidian (`Argon2id` + `HKDF-SHA256` + `AES-256-GCM`) before leaving your device. GitHub only ever sees `format.json`, `manifest.enc`, and opaque `blobs/<xx>/<hex>.enc` ciphertext files.

---

## Quick Start (Serverless — Direct to GitHub)

Works on **desktop and mobile** (`isDesktopOnly: false`) with zero hosting required.

### 1. Create a backup repository on GitHub
Create a new empty repository on GitHub (private or public, e.g. `your-user/vault-backup`).

### 2. Create a fine-grained GitHub Personal Access Token
1. Open **GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**.
2. Under **Repository access**, select **Only select repositories** and choose your backup repo.
3. Under **Repository permissions**, set **Contents** to **Read and write** (leave all other permissions off).
4. Copy the generated token (`github_pat_...`).

### 3. Install & configure the Obsidian plugin
- **Community Plugins:** Search for **Encrypted GitHub Backup** under **Settings → Community plugins → Browse** (or install via [BRAT](https://github.com/TfTHacker/obsidian42-brat) with `alexboden/obsidian-encrypted-github-backup`, or download `manifest.json`, `main.js`, and `styles.css` from the [latest release](https://github.com/alexboden/obsidian-encrypted-github-backup/releases/latest)).
- Open **Settings → Encrypted GitHub Backup**:
  - **Backup destination:** `Direct to GitHub (no server)`
  - **GitHub repository:** `your-user/vault-backup`
  - **GitHub branch:** `main`
  - **GitHub personal access token:** paste your fine-grained PAT
  - **Vault passphrase:** enter a strong passphrase and save it in a password manager (it cannot be recovered if lost)
- Click **Test connection**, then **Back up now** (or click the upload-cloud ribbon icon).

---

## Optional: Self-Hosted Docker Server Mode

Prefer keeping GitHub SSH deploy keys off your devices, faster large-vault pushes via native Git, or hosting the web decryptor on your homelab (including private-repo restore without a GitHub PAT)? Use **Self-hosted backup server** mode instead — it writes the exact same encrypted Git format.

### 1. Run guided server setup
```bash
git clone https://github.com/alexboden/obsidian-encrypted-github-backup.git
cd obsidian-encrypted-github-backup
npm install
npm run setup
```
`npm run setup` generates an Ed25519 SSH deploy key (`secrets/deploy_key`), pins GitHub's SSH host keys (`secrets/known_hosts`), generates a random 256-bit `API_TOKEN` and Vault Passphrase, and writes `.env` (`0600`). Add the printed SSH public key to your backup repo under **Settings → Deploy keys** with **Allow write access**.

### 2. Start the container
```bash
docker compose up -d
curl -sS http://127.0.0.1:8080/api/v1/health
# {"ok":true,"initialized":false}
```
Put the container behind an HTTPS reverse proxy (e.g. Caddy over Tailscale) for remote/mobile access, then switch **Backup destination** in plugin settings to **Self-hosted backup server** and enter your server URL, `API_TOKEN`, and Vault Passphrase.

---

## Restoring a Backup

### In the browser
Open the minimal client-side web decryptor (hosted at `/` on your Docker server, or built statically from `packages/web/dist`):
- **GitHub Repo:** Enter `owner/repo` (plus an optional read-only GitHub PAT for private repos) and your Vault Passphrase → **Decrypt & Download Vault (.zip)**.
- **Local ZIP / Folder:** Select a GitHub "Download ZIP" or local clone for 100% offline browser decryption.
- **This Server:** When served by the Docker server, decrypt private backup repos with your Server API token (no GitHub PAT required).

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
  - Per-blob keys: encrypt each file (chunked at 20 MiB to stay safely under GitHub limits) with `AES-256-GCM` and AAD bound to `blobId`.
- **Format Pinning:** After the first backup, the plugin pins the SHA-256 fingerprint of `format.json` locally and refuses silent server/repository resets or format substitution.

## Network Usage & Privacy Disclosure

- **Direct to GitHub mode (default):** Connects **only** to `https://api.github.com` for the single repository and fine-grained personal access token you configure.
- **Self-hosted server mode (optional):** Connects **only** to the backup server URL you configure (`http://` is blocked for non-loopback hosts unless explicitly enabled).
- The plugin includes no telemetry, analytics, or third-party tracking endpoints.
- All note contents, attachments, filenames, and folder paths are encrypted locally inside Obsidian before transmission.
- Your configured token (`githubToken` or `apiToken`) and `passphrase` are stored locally in the plugin's `data.json` so scheduled backups can run unattended. This plugin always excludes its own directory from backups, but you should avoid syncing your vault's plugin directory to untrusted cloud services.

## Development

```bash
npm install
npm run build
npm run typecheck
npm test
```

## License

[MIT](LICENSE)
