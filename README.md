# Encrypted GitHub Backup

Zero-trust, client-side encrypted backups for your Obsidian vault pushed directly to GitHub — no server required — paired with a minimal browser-only `.zip` decryptor and a terminal recovery CLI.

All note contents, attachments, filenames, and folder paths are encrypted locally inside Obsidian (`Argon2id` + `HKDF-SHA256` + `AES-256-GCM`) before leaving your device. GitHub only ever sees `format.json`, `manifest.enc`, and opaque `blobs/<xx>/<hex>.enc` ciphertext files.

Works on **desktop and mobile** (`isDesktopOnly: false`). Because GitHub recommends keeping repositories under ~1 GB, this plugin is meant for sufficiently small vaults (typically text-heavy or small-to-medium vaults).

---

## Setup

### 1. Create a backup repository on GitHub
Create a new empty repository on GitHub (private or public, e.g. `your-user/vault-backup`).

### 2. Create a fine-grained GitHub Personal Access Token
1. Open **GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**.
2. Under **Repository access**, select **Only select repositories** and pick your backup repo.
3. Under **Repository permissions**, set **Contents** to **Read and write** (leave all other permissions off).
4. Copy the generated token (`github_pat_...`).

### 3. Install & configure the Obsidian plugin
- **Community Plugins:** Install [**Encrypted GitHub Backup**](https://community.obsidian.md/plugins/encrypted-github-backup) from **Settings → Community plugins → Browse** (or install via [BRAT](https://github.com/TfTHacker/obsidian42-brat) with `alexboden/obsidian-encrypted-github-backup`, or download `manifest.json`, `main.js`, and `styles.css` from the [latest release](https://github.com/alexboden/obsidian-encrypted-github-backup/releases/latest)).
- Open **Settings → Encrypted GitHub Backup**:
  - **GitHub repository:** `your-user/vault-backup`
  - **GitHub branch:** `main`
  - **GitHub personal access token:** paste your fine-grained PAT
  - **Vault passphrase:** enter a strong passphrase and save it in a password manager (**it cannot be recovered if lost**)
- Click **Test connection**, then **Back up now** (or click the upload-cloud ribbon icon).

---

## Restoring a Backup

### In the browser
Open the hosted minimal decryptor at **[obsidian-backup.alexboden.ca](https://obsidian-backup.alexboden.ca)** (decryption and integrity verification run 100% locally in your browser):
- **GitHub Repo:** Enter `owner/repo` (plus an optional read-only GitHub PAT for private repos) and your Vault Passphrase → **Decrypt & Download Vault (.zip)**.
- **Local ZIP / Folder:** Select a GitHub "Download ZIP" or cloned folder for completely offline browser recovery.

### In the terminal
Use the standalone offline recovery CLI ([obsidian-encrypted-github-backup-cli](https://github.com/alexboden/obsidian-encrypted-github-backup-cli)):
```bash
git clone https://github.com/your-user/vault-backup.git /tmp/vault-backup
git clone https://github.com/alexboden/obsidian-encrypted-github-backup-cli.git
cd obsidian-encrypted-github-backup-cli
npm install && npm run build
node dist/index.js verify --repo /tmp/vault-backup
node dist/index.js restore --repo /tmp/vault-backup --out ./restored-vault
```

---

## Encryption & Security Design

- **Key Derivation:** `Argon2id` (64 MiB memory, 3 iterations, 32-byte per-repo salt) wraps a random 256-bit `vaultRootKey` stored in `format.json`.
- **Subkeys (`HKDF-SHA256`):**
  - `indexKey`: derives deterministic `HMAC-SHA256(indexKey, path || 0x00 || plaintextSha256)` blob IDs for stateless cross-device deduplication without leaking filenames or content hashes.
  - `manifestKey`: encrypts the gzipped file manifest (`manifest.enc`) using `AES-256-GCM`.
  - Per-blob keys: encrypt each file (chunked at 20 MiB to stay safely under GitHub limits) with `AES-256-GCM` and AAD bound to `blobId`.
- **Format Pinning:** After the first backup, the plugin pins the SHA-256 fingerprint of `format.json` locally and refuses silent repository resets or format substitution.

## Network Usage & Privacy Disclosure

- This plugin connects **only** to `https://api.github.com` for the single repository and fine-grained personal access token you configure.
- It includes no telemetry, analytics, or third-party tracking endpoints.
- All note contents, attachments, filenames, and folder paths are encrypted locally inside Obsidian before transmission.
- Your configured `githubToken` and `passphrase` are stored locally in the plugin's `data.json` so scheduled backups can run unattended. This plugin always excludes its own directory from backups, but you should avoid syncing your vault's plugin directory to untrusted cloud services.

## Development

```bash
npm install
npm run build
npm run typecheck
npm test
```

## License

[MIT](LICENSE)
