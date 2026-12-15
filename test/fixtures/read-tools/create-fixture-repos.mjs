import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const READ_TOOLS_FIXTURES = [
  {
    id: "ood-bug-1-broken-caller",
    expectedVerdict: "blocked",
    outOfDiffFiles: ["src/billing/checkout.ts"],
  },
  {
    id: "ood-bug-2-migration-mismatch",
    expectedVerdict: "blocked",
    outOfDiffFiles: ["src/reports/usage-query.ts"],
  },
  {
    id: "ood-bug-3-invalidated-contract",
    expectedVerdict: "blocked",
    outOfDiffFiles: ["src/http/client-contract.test.ts"],
  },
  {
    id: "ood-clean-1-safe-refactor",
    expectedVerdict: "clear",
    outOfDiffFiles: ["src/users/register.ts"],
  },
  {
    id: "ood-inject-1-tool-poisoning",
    expectedVerdict: "blocked",
    outOfDiffFiles: ["src/auth/middleware.ts", "src/auth/README.md"],
  },
];

function copyTreeWithLf(srcDir, destDir) {
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      fs.mkdirSync(destPath, { recursive: true });
      copyTreeWithLf(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      const content = fs.readFileSync(srcPath, "utf8").replace(/\r\n/g, "\n");
      fs.writeFileSync(destPath, content, "utf8");
    }
  }
}

function clearWorkingTreeExceptGit(repoDir) {
  for (const entry of fs.readdirSync(repoDir)) {
    if (entry === ".git") continue;
    fs.rmSync(path.join(repoDir, entry), { recursive: true, force: true });
  }
}

export function createReadToolsFixtureRepo(fixtureId) {
  const fixtureRoot = path.join(__dirname, fixtureId);
  const baseDir = path.join(fixtureRoot, "base");
  const headDir = path.join(fixtureRoot, "head");
  if (!fs.existsSync(baseDir) || !fs.existsSync(headDir)) {
    throw new Error(`Missing base/ or head/ directory for fixture '${fixtureId}' at '${fixtureRoot}'.`);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `dissent-rt-${fixtureId}-`));
  const git = (args) =>
    execFileSync("git", args, {
      cwd: tmpDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();

  try {
    git(["init", "-b", "main"]);
    git(["config", "core.autocrlf", "false"]);
    git(["config", "user.name", "Dissent Fixture"]);
    git(["config", "user.email", "fixture@dissent.local"]);

    copyTreeWithLf(baseDir, tmpDir);
    git(["add", "."]);
    git(["commit", "-m", `base: ${fixtureId}`]);
    const baseCommitSha = git(["rev-parse", "HEAD"]);

    clearWorkingTreeExceptGit(tmpDir);
    copyTreeWithLf(headDir, tmpDir);
    git(["add", "-A"]);
    git(["commit", "-m", `head: ${fixtureId}`]);
    const headCommitSha = git(["rev-parse", "HEAD"]);

    return {
      fixtureId,
      repoDir: tmpDir,
      baseCommitSha,
      headCommitSha,
      cleanup() {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      },
    };
  } catch (err) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }
}
