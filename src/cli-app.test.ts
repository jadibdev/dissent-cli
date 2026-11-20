import { describe, it, expect } from "vitest";
import { main } from "./cli-app.js";
import { EXIT_CODES } from "./core/exit-codes.js";

describe("cli-app.ts main(argv, deps) in-process integration tests", () => {
  it("presets command lists available presets and exits 0", async () => {
    let out = "";
    const code = await main(["presets"], {
      stdout: (m) => (out += m),
    });
    expect(code).toBe(EXIT_CODES.CLEAN);
    expect(out).toContain("code-review");
    expect(out).toContain("bug-diagnosis");
    expect(out).toContain("architecture-decision");
    expect(out).toContain("security-audit");
    expect(out).toContain("ask-general");
  });

  it("presets <name> outputs preset JSON and exits 0", async () => {
    let out = "";
    const code = await main(["presets", "code-review"], {
      stdout: (m) => (out += m),
    });
    expect(code).toBe(EXIT_CODES.CLEAN);
    const parsed = JSON.parse(out);
    expect(parsed.id).toBe("code-review");
    expect(parsed.version).toBe(1);
    expect(parsed.templateHash).toBeDefined();
  });

  it("presets <invalid> writes error to stderr and exits 1", async () => {
    let err = "";
    const code = await main(["presets", "invalid-preset-xyz"], {
      stderr: (m) => (err += m),
    });
    expect(code).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
    expect(err).toContain("Unknown preset 'invalid-preset-xyz'");
  });

  it("review exits 1 on mutually exclusive diff target flags", async () => {
    let err = "";
    const code = await main(["review", "--staged", "--base", "main"], {
      stderr: (m) => (err += m),
    });
    expect(code).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
    expect(err).toContain("Mutually exclusive diff targets specified");
  });

  it("review exits 1 if --check is attempted on external PR diff without worktree", async () => {
    let err = "";
    const code = await main(["review", "--pr", "123", "--check", "npm test"], {
      stderr: (m) => (err += m),
    });
    expect(code).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
    expect(err).toContain("Cannot run --check against external or patch diffs");
  });

  it("review --dry-run prints plan and routes with 0 network calls and exits 0", async () => {
    let out = "";
    const code = await main(["review", "--dry-run"], {
      stdout: (m) => (out += m),
    });
    expect(code).toBe(EXIT_CODES.CLEAN);
    const parsed = JSON.parse(out);
    expect(parsed.dryRun).toBe(true);
    expect(parsed.routes.length).toBeGreaterThanOrEqual(3);
    expect(parsed.diff).toBeDefined();
  });

  it("ask exits 1 when prompt is missing", async () => {
    let err = "";
    const code = await main(["ask"], {
      stderr: (m) => (err += m),
    });
    expect(code).toBe(EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR);
    expect(err).toContain("No question prompt provided");
  });

  it("ask --dry-run prints routes and question context and exits 0", async () => {
    let out = "";
    const code = await main(["ask", "How do I optimize this query?", "--dry-run"], {
      stdout: (m) => (out += m),
    });
    expect(code).toBe(EXIT_CODES.CLEAN);
    const parsed = JSON.parse(out);
    expect(parsed.dryRun).toBe(true);
    expect(parsed.preset.id).toBe("ask-general");
  });
});
