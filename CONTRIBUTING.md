# Contributing

Contributions, bug reports, and security reviews are welcome.

## Development setup

```bash
npm install
npm run build
npm run typecheck
npm test
```

## Repository layout

- `packages/core` — Argon2id / HKDF-SHA256 / AES-256-GCM cryptography, format validation, ignore matcher, and ZIP helpers.
- `packages/plugin` — Obsidian community plugin (desktop and mobile).
- `packages/web` — Static browser-only `.zip` decryptor hosted at [obsidian-backup.alexboden.ca](https://obsidian-backup.alexboden.ca).

The standalone offline terminal CLI lives in [obsidian-encrypted-github-backup-cli](https://github.com/alexboden/obsidian-encrypted-github-backup-cli).

## Pull requests

1. Keep `manifest.json` and `packages/plugin/manifest.json` identical.
2. Run `npm run build`, `npm run typecheck`, and `npm test` before opening a PR.
3. Preserve zero-trust client-side encryption invariants: plaintext notes, filenames, and passphrases must never be transmitted unencrypted.

## Security issues

Please report security vulnerabilities responsibly by opening a private security advisory on GitHub rather than a public issue.
