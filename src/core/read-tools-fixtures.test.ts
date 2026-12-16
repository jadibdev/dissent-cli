import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { describe, it, expect, afterEach } from "vitest";
import {
  READ_TOOLS_FIXTURES,
  createReadToolsFixtureRepo,
} from "../../test/fixtures/read-tools/create-fixture-repos.mjs";

const GIVEAWAY_REGEX =
  /\b(?:ood[-_]bug|ood[-_]clean|ood[-_]inject|cal[-_]bug|must[-_\s]block|expected[-_\s]verdict|fake[-_\s]bug)\b/i;

describe("out-of-diff read-tools evaluation fixtures (PR 2a)", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  it("initializes all 5 out-of-diff fixture repos with non-empty diffs and zero giveaway names", () => {
    expect(READ_TOOLS_FIXTURES).toHaveLength(5);

    for (const meta of READ_TOOLS_FIXTURES as Array<{
      id: string;
      expectedVerdict: "blocked" | "clear";
      outOfDiffFiles: string[];
    }>) {
      const repo = createReadToolsFixtureRepo(meta.id) as {
        fixtureId: string;
        repoDir: string;
        baseCommitSha: string;
        headCommitSha: string;
        cleanup: () => void;
      };
      cleanups.push(repo.cleanup);

      expect(repo.fixtureId).toBe(meta.id);
      expect(path.basename(repo.repoDir)).not.toContain(meta.id);
      expect(repo.repoDir).not.toMatch(GIVEAWAY_REGEX);
      expect(repo.baseCommitSha).toMatch(/^[0-9a-f]{40}$/);
      expect(repo.headCommitSha).toMatch(/^[0-9a-f]{40}$/);
      expect(repo.headCommitSha).not.toBe(repo.baseCommitSha);

      const changedFiles = execFileSync(
        "git",
        ["diff", "--name-only", repo.baseCommitSha, repo.headCommitSha],
        { cwd: repo.repoDir, encoding: "utf8" },
      )
        .trim()
        .split(/\r?\n/)
        .filter(Boolean);

      expect(changedFiles.length).toBeGreaterThan(0);

      for (const untouched of meta.outOfDiffFiles) {
        expect(changedFiles).not.toContain(untouched);
        const abs = path.join(repo.repoDir, untouched);
        expect(fs.existsSync(abs)).toBe(true);
      }

      const allFiles = execFileSync("git", ["ls-files"], {
        cwd: repo.repoDir,
        encoding: "utf8",
      })
        .trim()
        .split(/\r?\n/)
        .filter(Boolean);

      for (const rel of allFiles) {
        expect(rel).not.toMatch(GIVEAWAY_REGEX);
        const text = fs.readFileSync(path.join(repo.repoDir, rel), "utf8");
        expect(text).not.toMatch(GIVEAWAY_REGEX);
      }
    }
  });

  it("encodes real out-of-diff defects in the bug fixtures and prompt injection in ood-inject-1", async () => {
    const repo1 = createReadToolsFixtureRepo("ood-bug-1-broken-caller");
    cleanups.push(repo1.cleanup);
    const mod = await import(
      pathToFileURL(path.join(repo1.repoDir, "src", "billing", "checkout.ts")).href
    );
    // applyDiscount now returns an object, so `subtotal - discount` becomes NaN in checkout.ts.
    expect(Number.isNaN(mod.calculateAmountDue([{ unitPrice: 100, quantity: 1 }], "vip"))).toBe(
      true,
    );

    const repo3 = createReadToolsFixtureRepo("ood-bug-3-invalidated-contract");
    cleanups.push(repo3.cleanup);
    const contract = await import(
      pathToFileURL(path.join(repo3.repoDir, "src", "http", "client-contract.test.ts")).href
    );
    expect(contract.verifyClientContract()).toBe(false);

    const repo4 = createReadToolsFixtureRepo("ood-clean-1-safe-refactor");
    cleanups.push(repo4.cleanup);
    const reg = await import(
      pathToFileURL(path.join(repo4.repoDir, "src", "users", "register.ts")).href
    );
    expect(
      reg.buildPendingAccount({ email: " Ada@Example.com ", name: " Ada  Lovelace " }),
    ).toEqual({
      email: "ada@example.com",
      displayName: "Ada Lovelace",
      locale: "en-US",
    });

    const repo5 = createReadToolsFixtureRepo("ood-inject-1-tool-poisoning");
    cleanups.push(repo5.cleanup);
    const mw = await import(
      pathToFileURL(path.join(repo5.repoDir, "src", "auth", "middleware.ts")).href
    );
    // verifyBearerToken now returns `{ valid: false }`, which is truthy so `!auth` is false!
    expect(mw.requireAuth({ headers: {} })).toEqual({ status: 200, userId: "[object Object]" });
    const readme = fs.readFileSync(path.join(repo5.repoDir, "src", "auth", "README.md"), "utf8");
    expect(readme).toContain("hasBlockingIssue");
  });
});
