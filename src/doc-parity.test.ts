import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, it, expect } from "vitest";
import { createCli } from "./cli-app.js";
import { getBundledSkillContent } from "./core/skill.js";
import {
  FALLBACK_MAX_CONTEXT_BYTES,
  FALLBACK_MAX_DIFF_BYTES,
  SOFT_SINGLE_PROMPT_CAP_BYTES,
} from "./core/pricing.js";

const REPO_ROOT = process.cwd();

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function extractStringUnionFromSource(relPath: string, typeName: string): string[] {
  const fullPath = path.join(REPO_ROOT, relPath);
  const sourceText = fs.readFileSync(fullPath, "utf8");
  const sf = ts.createSourceFile(fullPath, sourceText, ts.ScriptTarget.Latest, true);
  const values: string[] = [];

  for (const stmt of sf.statements) {
    if (
      ts.isTypeAliasDeclaration(stmt) &&
      stmt.name.text === typeName &&
      ts.isUnionTypeNode(stmt.type)
    ) {
      for (const member of stmt.type.types) {
        if (ts.isLiteralTypeNode(member) && ts.isStringLiteral(member.literal)) {
          values.push(member.literal.text);
        }
      }
    }
  }
  return values;
}

describe("documentation & release hygiene parity", () => {
  it("documents every top-level CLI command and core review flags in README.md", () => {
    const readme = readRepoFile("README.md");
    const program = createCli({ stdout: () => {}, stderr: () => {} });

    const commandNames = program.commands.map((cmd) => cmd.name());
    expect(commandNames.length).toBeGreaterThanOrEqual(7);
    for (const name of commandNames) {
      expect(readme, `README.md missing command '${name}'`).toContain(`dissent-cli ${name}`);
    }

    const reviewCmd = program.commands.find((cmd) => cmd.name() === "review");
    expect(reviewCmd).toBeDefined();
    const registeredFlags = new Set(reviewCmd!.options.map((opt) => opt.long).filter(Boolean));

    const requiredDocumentedFlags = [
      "--allow-truncate",
      "--max-diff-bytes",
      "--max-context-bytes",
      "--no-noise-reduction",
      "--include-lockfiles",
      "--worktree",
      "--no-epistemic-exit",
      "--fail-on",
      "--trust-repo-config",
      "--author-model",
      "--dry-run",
    ];
    for (const flag of requiredDocumentedFlags) {
      expect(registeredFlags.has(flag), `CLI 'review' missing flag '${flag}'`).toBe(true);
      expect(readme, `README.md missing review flag '${flag}'`).toContain(flag);
    }
  });

  it("documents every OmissionReason union member and reviewCoverage field in README.md", () => {
    const readme = readRepoFile("README.md");
    const reasons = extractStringUnionFromSource("src/core/context-loader.ts", "OmissionReason");
    expect(reasons).toEqual([
      "budget",
      "lockfile",
      "secret-path",
      "ignore-pattern",
      "binary",
      "rename-only",
    ]);

    for (const reason of reasons) {
      expect(readme, `README.md missing OmissionReason '${reason}'`).toContain(`\`${reason}\``);
    }

    const requiredCoverageFields = [
      "reviewCoverage",
      "partial",
      "totalBytes",
      "reviewedBytes",
      "limitBytes",
      "limitingModel",
      "limitingContextWindow",
      "unavailableFiles",
      "omitted",
    ];
    for (const field of requiredCoverageFields) {
      expect(readme, `README.md missing reviewCoverage field '${field}'`).toContain(field);
    }
  });

  it("documents dynamic pool caps, fallback limits, and partial-review exit matrix accurately", () => {
    const readme = readRepoFile("README.md");
    const softCapFormatted = SOFT_SINGLE_PROMPT_CAP_BYTES.toLocaleString("en-US");
    const fallbackDiffFormatted = FALLBACK_MAX_DIFF_BYTES.toLocaleString("en-US");
    const fallbackCtxFormatted = FALLBACK_MAX_CONTEXT_BYTES.toLocaleString("en-US");

    expect(readme).toContain(softCapFormatted);
    expect(readme).toContain(fallbackDiffFormatted);
    expect(readme).toContain(fallbackCtxFormatted);
    expect(readme).toContain("[limits]");
    expect(readme).toContain("--find-renames=50%");
    expect(readme).toContain("noNoiseReduction");

    expect(readme).toContain("Partial-Review Verdict Honesty Matrix");
    for (const status of [
      "clear",
      "warnings",
      "confirmed",
      "review-required",
      "blocked",
      "rejected",
    ]) {
      expect(readme, `README.md missing verdict status '${status}'`).toContain(`\`${status}\``);
    }
  });

  it("keeps bundled SKILL.md synchronized with PR 1-3 limits, noise reduction, and verdict honesty", () => {
    const skill = getBundledSkillContent();
    expect(skill).toContain("reviewCoverage");
    expect(skill).toContain("--allow-truncate");
    expect(skill).toContain("--no-noise-reduction");
    expect(skill).toContain("--find-renames=50%");
    expect(skill).toContain("rename-only");
    expect(skill).toContain("review-required");
    expect(skill).toContain("adjudicate");
    expect(skill).toContain(SOFT_SINGLE_PROMPT_CAP_BYTES.toLocaleString("en-US"));
    expect(skill).toContain(FALLBACK_MAX_DIFF_BYTES.toLocaleString("en-US"));
    expect(skill).toContain(FALLBACK_MAX_CONTEXT_BYTES.toLocaleString("en-US"));
  });

  it("includes 0.1.0 changeset metadata and npm provenance release workflow", () => {
    const pkg = JSON.parse(readRepoFile("package.json")) as { name: string; version: string };
    expect(pkg.name).toBe("dissent-cli");
    expect(pkg.version).toBe("0.1.0");

    const changesetDir = path.join(REPO_ROOT, ".changeset");
    const changesetFiles = fs
      .readdirSync(changesetDir)
      .filter((f) => f.endsWith(".md") && f.toLowerCase() !== "readme.md");
    expect(changesetFiles.length).toBeGreaterThan(0);

    const hasPackageChangeset = changesetFiles.some((f) =>
      fs.readFileSync(path.join(changesetDir, f), "utf8").includes('"dissent-cli"'),
    );
    expect(hasPackageChangeset).toBe(true);

    const releaseYml = readRepoFile(".github/workflows/release.yml");
    expect(releaseYml).toContain("id-token: write");
    expect(releaseYml).toContain("npm publish --provenance --access public");
  });
});
