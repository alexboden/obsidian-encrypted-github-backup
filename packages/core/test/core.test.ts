import { describe, expect, it } from "vitest";
import {
  IntegrityError,
  InvalidPassphraseError,
  blobRepoPath,
  computeSnapshotTag,
  createIgnoreMatcher,
  createNewVault,
  createVaultZip,
  decryptBlob,
  decryptFileBlobs,
  decryptManifest,
  defaultIgnorePatterns,
  encryptBlob,
  encryptFileBlobs,
  encryptManifest,
  hexToBytes,
  isValidBlobId,
  normalizeVaultPath,
  parseVaultFormat,
  parseVaultManifest,
  planFileEntry,
  readRepoZip,
  rotatePassphrase,
  unlockVault,
  zeroizeKeys,
  type VaultManifest
} from "../src/index.js";

const FAST_KDF = { memoryKiB: 1024, iterations: 1, parallelism: 1 };
const enc = new TextEncoder();
const dec = new TextDecoder();

describe("@oegb/core crypto & format", () => {
  it("creates, unlocks, and rejects wrong passphrases", async () => {
    const { format, keys } = await createNewVault("correct horse battery staple", {
      kdf: FAST_KDF
    });
    const parsedFormat = parseVaultFormat(JSON.parse(JSON.stringify(format)));
    const unlocked = await unlockVault("correct horse battery staple", parsedFormat);

    // Default unlock drops raw root key bytes from JS heap (M-9)
    expect(unlocked.rootKeyRaw.byteLength).toBe(0);
    expect(keys.rootKeyRaw.byteLength).toBe(0);

    await expect(unlockVault("wrong passphrase", parsedFormat)).rejects.toThrow(
      InvalidPassphraseError
    );

    const unlockedWithRoot = await unlockVault("correct horse battery staple", parsedFormat, {
      retainRootKey: true
    });
    expect(unlockedWithRoot.rootKeyRaw.byteLength).toBe(32);
    zeroizeKeys(unlockedWithRoot);
    expect(unlockedWithRoot.rootKeyRaw.every((b) => b === 0)).toBe(true);
  });

  it("rejects out-of-bounds KDF parameters and invalid salt/iv lengths", async () => {
    const { format } = await createNewVault("bounds-test", { kdf: FAST_KDF });
    expect(() =>
      parseVaultFormat({ ...format, kdf: { ...format.kdf, memoryKiB: 9999999 } })
    ).toThrow();
    expect(() =>
      parseVaultFormat({ ...format, kdf: { ...format.kdf, iterations: 100 } })
    ).toThrow();
    expect(() =>
      parseVaultFormat({ ...format, kdf: { ...format.kdf, salt: "YWJj" } })
    ).toThrow();
    expect(() =>
      parseVaultFormat({
        ...format,
        wrappedRootKey: { ...format.wrappedRootKey, iv: "YWJj" }
      })
    ).toThrow();
    expect(() =>
      parseVaultFormat({ ...format, chunkSizeBytes: 200 * 1024 * 1024 })
    ).toThrow();
    expect(() =>
      parseVaultFormat({ ...format, kdf: { ...format.kdf, memoryKiB: 8, parallelism: 8 } })
    ).toThrow();
    expect(() => hexToBytes("1z")).toThrow();
    expect(() => hexToBytes(" a")).toThrow();
    expect(hexToBytes("0aff")).toEqual(new Uint8Array([0x0a, 0xff]));
  });

  it("supports default production Argon2id parameters (64 MiB)", async () => {
    const { format } = await createNewVault("strong-default-passphrase");
    expect(format.kdf.memoryKiB).toBe(65536);
    expect(format.kdf.iterations).toBe(3);
    const unlocked = await unlockVault("strong-default-passphrase", format);
    zeroizeKeys(unlocked);
  });

  it("rotates passphrase while keeping existing blobs readable", async () => {
    const { format, keys } = await createNewVault("old-passphrase", { kdf: FAST_KDF });
    const noteBytes = enc.encode("# Secret Note\nHello world!");
    const entry = await planFileEntry(keys, "Notes/Secret.md", noteBytes, 1700000000000);
    const encrypted = await encryptFileBlobs(keys, entry, noteBytes);

    const rotatable = await unlockVault("old-passphrase", format, { retainRootKey: true });
    const rotatedFormat = await rotatePassphrase(rotatable, "new-passphrase");
    zeroizeKeys(rotatable);
    await expect(rotatePassphrase(rotatable, "another-passphrase")).rejects.toThrow();
    await expect(unlockVault("old-passphrase", rotatedFormat)).rejects.toThrow(
      InvalidPassphraseError
    );

    const newKeys = await unlockVault("new-passphrase", rotatedFormat);
    const decrypted = await decryptFileBlobs(
      newKeys,
      entry,
      encrypted.map((b) => b.bytes)
    );
    expect(dec.decode(decrypted)).toBe("# Secret Note\nHello world!");

    // Deterministic blobId remains identical across passphrase rotation
    const entryAfter = await planFileEntry(newKeys, "Notes/Secret.md", noteBytes, 1700000000000);
    expect(entryAfter.blobs).toEqual(entry.blobs);
    expect(rotatedFormat.kdf.salt).not.toBe(format.kdf.salt);
  });

  it("produces deterministic blobIds across devices and detects tampering/blob-swapping", async () => {
    const { format, keys: deviceA } = await createNewVault("shared-pass", { kdf: FAST_KDF });
    const deviceB = await unlockVault("shared-pass", format);

    const noteA = enc.encode("Same content in note A");
    const noteB = enc.encode("Same content in note A"); // identical content, different path

    const entryA1 = await planFileEntry(deviceA, "Folder/A.md", noteA, 1000);
    const entryA2 = await planFileEntry(deviceB, "Folder/A.md", noteA, 2000);
    const entryB = await planFileEntry(deviceA, "Folder/B.md", noteB, 1000);

    expect(entryA1.blobs).toEqual(entryA2.blobs);
    expect(entryA1.blobs).not.toEqual(entryB.blobs);

    const encA = await encryptBlob(deviceA, entryA1.blobs[0]!, noteA);

    // Tampered ciphertext byte must fail authentication
    const tampered = new Uint8Array(encA);
    tampered[tampered.length - 1] ^= 0xff;
    await expect(decryptBlob(deviceB, entryA1.blobs[0]!, tampered)).rejects.toThrow(IntegrityError);

    // Unknown flag bits must be rejected
    const badFlags = new Uint8Array(encA);
    badFlags[4] = 0x80;
    await expect(decryptBlob(deviceB, entryA1.blobs[0]!, badFlags)).rejects.toThrow(IntegrityError);

    // Swapping blob A into blob B's slot must fail AAD / key binding
    await expect(decryptBlob(deviceB, entryB.blobs[0]!, encA)).rejects.toThrow(IntegrityError);
  });

  it("splits and reassembles large files across chunks", async () => {
    const { keys } = await createNewVault("chunk-pass", {
      kdf: FAST_KDF,
      chunkSizeBytes: 1024
    });

    const data = new Uint8Array(2500);
    for (let i = 0; i < data.length; i++) {
      data[i] = (i * 31) & 0xff;
    }

    const entry = await planFileEntry(keys, "Attachments/large.bin", data, 123456);
    expect(entry.blobs.length).toBe(3);
    expect(entry.blobs[0]).toMatch(/^[0-9a-f]{64}\.p0$/);
    expect(entry.blobs[2]).toMatch(/^[0-9a-f]{64}\.p2$/);
    expect(isValidBlobId(entry.blobs[0]!)).toBe(true);
    expect(blobRepoPath(entry.blobs[1]!)).toMatch(/^blobs\/[0-9a-f]{2}\/[0-9a-f]{64}\.p1\.enc$/);

    const encrypted = await encryptFileBlobs(keys, entry, data);
    expect(encrypted.length).toBe(3);

    const restored = await decryptFileBlobs(
      keys,
      entry,
      encrypted.map((c) => c.bytes)
    );
    expect(restored).toEqual(data);

    // Reordering chunks must fail authentication
    await expect(
      decryptFileBlobs(keys, entry, [encrypted[1]!.bytes, encrypted[0]!.bytes, encrypted[2]!.bytes])
    ).rejects.toThrow(IntegrityError);
  });

  it("encrypts and decrypts manifest and computes stable snapshotTag", async () => {
    const { keys } = await createNewVault("manifest-pass", { kdf: FAST_KDF });
    const entry1 = await planFileEntry(keys, "b.md", enc.encode("B"), 100);
    const entry2 = await planFileEntry(keys, "a.md", enc.encode("A"), 200);

    const manifest1: VaultManifest = {
      version: 1,
      createdAt: "2026-12-13T10:00:00Z",
      vaultName: "MyVault",
      files: [entry1, entry2]
    };
    const manifest2: VaultManifest = {
      version: 1,
      createdAt: "2026-12-13T11:00:00Z",
      vaultName: "MyVault",
      files: [entry2, entry1] // different order & timestamp, identical content
    };

    const tag1 = await computeSnapshotTag(keys, manifest1);
    const tag2 = await computeSnapshotTag(keys, manifest2);
    expect(tag1).toBe(tag2);

    const encrypted = await encryptManifest(keys, manifest1);
    const decrypted = await decryptManifest(keys, encrypted);
    expect(decrypted).toEqual(manifest1);
  });

  it("rejects unsafe paths in manifest and normalizer", () => {
    expect(() => normalizeVaultPath("../escape.md")).toThrow();
    expect(() => normalizeVaultPath("a/../b.md")).toThrow();
    expect(() => normalizeVaultPath("bad\x1bname.md")).toThrow();
    expect(() => normalizeVaultPath("")).toThrow();
    expect(normalizeVaultPath("Folder\\Note.md")).toBe("Folder/Note.md");

    expect(() =>
      parseVaultManifest({
        version: 1,
        createdAt: "2026-12-13T00:00:00Z",
        vaultName: "V",
        files: [
          {
            path: "../evil.md",
            blobs: ["a".repeat(64)],
            size: 1,
            mtime: 1,
            sha256: "b".repeat(64)
          }
        ]
      })
    ).toThrow();
  });

  it("matches default ignore patterns accurately", () => {
    const matcher = createIgnoreMatcher([
      ...defaultIgnorePatterns(".obsidian"),
      "*.tmp",
      "Private/"
    ]);
    expect(matcher.isIgnored(".obsidian/workspace.json")).toBe(true);
    expect(matcher.isIgnored(".obsidian/cache/foo.json")).toBe(true);
    expect(matcher.isIgnored(".trash/deleted.md")).toBe(true);
    expect(matcher.isIgnored("Notes/.DS_Store")).toBe(true);
    expect(matcher.isIgnored("Drafts/test.tmp")).toBe(true);
    expect(matcher.isIgnored("Private/secret.md")).toBe(true);
    expect(matcher.isIgnored("Work/Private/secret.md")).toBe(true);
    expect(matcher.isIgnored(".obsidian/app.json")).toBe(false);
    expect(matcher.isIgnored("Notes/Daily.md")).toBe(false);

    // ReDoS regression: nested ** and repeated * must evaluate in linear/polynomial time
    const evilMatcher = createIgnoreMatcher([
      "**/**/**/**/**/**/**/**/x",
      "a*a*a*a*a*a*a*a*a*a*b"
    ]);
    const t0 = Date.now();
    expect(evilMatcher.isIgnored("a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/a/y")).toBe(false);
    expect(evilMatcher.isIgnored("aaaaaaaaaaaaaaaaaaaaaaaaaaaaac")).toBe(false);
    expect(Date.now() - t0).toBeLessThan(200);
  });

  it("creates vault ZIP (clamping out-of-range mtime), reads DEFLATE/STORED ZIP, and enforces limits", () => {
    const zip = createVaultZip([
      { path: "repo-main/format.json", data: enc.encode('{"version":1,"text":"hello hello hello"}'), mtime: 1000 },
      { path: "repo-main/blobs/aa/test.png", data: new Uint8Array([1, 2, 3]), mtime: Date.UTC(2200, 0, 1) }
    ]);
    const files = readRepoZip(zip);
    expect(files.has("format.json")).toBe(true);
    expect(dec.decode(files.get("format.json")!)).toBe('{"version":1,"text":"hello hello hello"}');
    expect(files.get("blobs/aa/test.png")).toEqual(new Uint8Array([1, 2, 3]));
    expect(() => readRepoZip(zip, 2)).toThrow(/safety limit/);
    expect(() => readRepoZip(zip, 1024 * 1024, 1)).toThrow(/entry count/);
  });
});
