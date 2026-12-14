import { describe, expect, it } from "vitest";
import { encodeGitRef, parseGitHubInput } from "../src/sources.js";

describe("@oegb/web sources", () => {
  it("parses GitHub URLs and shorthand formats", () => {
    expect(parseGitHubInput("octocat/vault-backup")).toEqual({
      owner: "octocat",
      repo: "vault-backup",
      ref: undefined
    });
    expect(parseGitHubInput("https://github.com/octocat/vault-backup.git")).toEqual({
      owner: "octocat",
      repo: "vault-backup",
      ref: undefined
    });
    expect(parseGitHubInput("https://github.com/octocat/vault-backup/tree/main")).toEqual({
      owner: "octocat",
      repo: "vault-backup",
      ref: "main"
    });
    expect(parseGitHubInput("https://github.com/octocat/vault-backup/commit/abc1234")).toEqual({
      owner: "octocat",
      repo: "vault-backup",
      ref: "abc1234"
    });
    expect(() => parseGitHubInput("https://gitlab.com/octocat/repo")).toThrow();
    expect(() => parseGitHubInput("../evil")).toThrow();
    expect(() => parseGitHubInput("")).toThrow();
  });

  it("validates and encodes Git refs safely without allowing dot-segment traversal", () => {
    expect(encodeGitRef("main")).toBe("main");
    expect(encodeGitRef("backup/obsidian")).toBe("backup/obsidian");
    expect(() => encodeGitRef("../other/repo")).toThrow();
    expect(() => encodeGitRef("main/../secret")).toThrow();
    expect(() => encodeGitRef("main@{1}")).toThrow();
    expect(() => encodeGitRef("")).toThrow();
  });
});
