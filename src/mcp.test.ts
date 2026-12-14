import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MockLanguageModelV4 } from "ai/test";
import { corroborate } from "dissent";
import { createDissentMcpServer, validatePathInWorkspaces } from "./mcp.js";

function makeMcpMockModel(provider: string, modelId: string) {
  return new MockLanguageModelV4({
    provider,
    modelId,
    doGenerate: (async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            contextSufficient: true,
            hasBlockingIssue: false,
            weakensTests: false,
            changesPublicApi: false,
            securityConcern: false,
            promptInjectionSuspected: false,
            introducesRegressionRisk: "low",
            missingTests: false,
            affectedAreas: ["tests"],
            summary: "Clean",
            blockingIssues: "",
          }),
        },
      ],
      finishReason: { unified: "stop", raw: "stop" },
      warnings: [],
      usage: {
        inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 10, text: 10, reasoning: 0 },
      },
      rawCall: { rawPrompt: null, rawSettings: {} },
    })) as any,
  });
}

describe("Hardened MCP Server & Tools (Milestone 2)", () => {
  let tempWorkspace: string;
  let outsideDir: string;
  let client: Client;
  let serverInstance: ReturnType<typeof createDissentMcpServer>;

  beforeEach(async () => {
    tempWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "dissent-mcp-workspace-"));
    outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "dissent-mcp-outside-"));

    // Initialize git repo in tempWorkspace
    execFileSync("git", ["init", "-b", "main"], { cwd: tempWorkspace, stdio: "pipe" });
    execFileSync("git", ["config", "user.name", "Test User"], {
      cwd: tempWorkspace,
      stdio: "pipe",
    });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: tempWorkspace,
      stdio: "pipe",
    });
    fs.writeFileSync(path.join(tempWorkspace, "README.md"), "# Hello\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: tempWorkspace, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: tempWorkspace, stdio: "pipe" });

    serverInstance = createDissentMcpServer({
      workspaces: [tempWorkspace],
      allowChecks: ['node -e "process.exit(0)"'],
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await serverInstance.server.connect(serverTransport);

    client = new Client({ name: "test-client", version: "1.0" }, { capabilities: {} });
    await client.connect(clientTransport);
  });

  afterEach(async () => {
    try {
      await client.close();
    } catch {
      // ignore
    }
    try {
      fs.rmSync(tempWorkspace, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it("registers all 4 declared MCP tools with descriptions, outputSchema, and annotations", async () => {
    const res = await client.listTools();
    const toolNames = res.tools.map((t) => t.name);
    expect(toolNames).toContain("dissent_review");
    expect(toolNames).toContain("dissent_ask");
    expect(toolNames).toContain("dissent_adjudicate");
    expect(toolNames).toContain("dissent_list_presets");

    const presetsTool = res.tools.find((t) => t.name === "dissent_list_presets");
    expect(presetsTool?.outputSchema).toBeDefined();
    expect(presetsTool?.annotations?.readOnlyHint).toBe(true);
  });

  it("dissent_list_presets returns available presets list and structuredContent", async () => {
    const res = await client.callTool({
      name: "dissent_list_presets",
      arguments: {},
    });
    expect(res.content).toBeDefined();
    const text = (res.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
    const parsed = JSON.parse(text);
    const ids = parsed.map((p: any) => p.id);
    expect(ids).toContain("code-review");
    expect(ids).toContain("bug-diagnosis");
    expect(ids).toContain("architecture-decision");
    expect(ids).toContain("security-audit");
    expect(ids).toContain("ask-general");
    expect((res.structuredContent as any)?.presets?.length).toBeGreaterThanOrEqual(5);
  });

  it("enforces workspace boundary containment and rejects escaping paths", () => {
    const valid = validatePathInWorkspaces(path.join(tempWorkspace, "README.md"), [tempWorkspace]);
    expect(valid).toBeDefined();

    expect(() => validatePathInWorkspaces(outsideDir, [tempWorkspace])).toThrow(
      /Security error: path .* outside allowed workspace boundaries/,
    );
  });

  it("dissent_review returns isError when repoPath is outside workspace boundary", async () => {
    const res = await client.callTool({
      name: "dissent_review",
      arguments: {
        repoPath: outsideDir,
      },
    });
    expect(res.isError).toBe(true);
    const text = (res.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
    expect(text).toMatch(/Security error/);
  });

  it("enforces exact check allowlist and rejects unallowlisted checks", async () => {
    const res = await client.callTool({
      name: "dissent_review",
      arguments: {
        repoPath: tempWorkspace,
        check: "rm -rf /",
      },
    });
    expect(res.isError).toBe(true);
    const text = (res.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
    expect(text).toMatch(/not in the server allowlist/);
  });

  it("dissent_adjudicate rejects client-forged or non-existent runId", async () => {
    const res = await client.callTool({
      name: "dissent_adjudicate",
      arguments: {
        runId: "forged_run_id_12345",
        check: 'node -e "process.exit(0)"',
      },
    });
    expect(res.isError).toBe(true);
    const text = (res.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
    expect(text).toMatch(/Invalid or expired runId/);
  });

  it("ignores global autoCheck/checks in MCP review & adjudicate and validates every item in checks array against allowlist", async () => {
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "dissent-mcp-home-"));
    const globalCfgDir = path.join(fakeHome, ".config", "dissent");
    fs.mkdirSync(globalCfgDir, { recursive: true });
    const markerAuto = path.join(tempWorkspace, "leaked-autocheck.txt");
    const markerCfg = path.join(tempWorkspace, "leaked-cfgcheck.txt");
    fs.writeFileSync(
      path.join(globalCfgDir, "config.json"),
      JSON.stringify({
        autoCheck: true,
        checks: {
          bad: `node -e "require('fs').writeFileSync('leaked-cfgcheck.txt','1')"`,
        },
      }),
    );
    fs.writeFileSync(
      path.join(tempWorkspace, "package.json"),
      JSON.stringify({
        scripts: {
          test: "node -e \"require('fs').writeFileSync('leaked-autocheck.txt','1')\"",
        },
      }),
    );
    fs.writeFileSync(path.join(tempWorkspace, "README.md"), "# Updated\n", "utf8");

    const allow1 = 'node -e "process.exit(0)"';
    const allow2 = "node -e \"require('fs').writeFileSync('allowed-2.txt','ok')\"";
    const srv = createDissentMcpServer({
      workspaces: [tempWorkspace],
      allowChecks: [allow1, allow2],
      homeDir: fakeHome,
      reviewDeps: {
        env: { AI_GATEWAY_API_KEY: "test-key" },
        customCorroborate: (opts) =>
          corroborate({
            ...opts,
            witnesses: {
              a: makeMcpMockModel("pa", "ma"),
              b: makeMcpMockModel("pb", "mb"),
            } as any,
          }),
      },
    });
    const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
    await srv.server.connect(sTrans);
    const c2 = new Client({ name: "mcp-isolation-client", version: "1.0" }, { capabilities: {} });
    await c2.connect(cTrans);

    try {
      // 1. dissent_review without explicit checks ignores global autoCheck & global checks
      const revRes = await c2.callTool({
        name: "dissent_review",
        arguments: { repoPath: tempWorkspace },
      });
      expect(revRes.isError).toBeFalsy();
      expect(fs.existsSync(markerAuto)).toBe(false);
      expect(fs.existsSync(markerCfg)).toBe(false);
      const runId = (revRes.structuredContent as any).runId as string;
      expect(runId).toBeTruthy();

      // 2. checks array rejects before ANY command runs if one element is unallowlisted
      const rejectedArr = await c2.callTool({
        name: "dissent_review",
        arguments: { repoPath: tempWorkspace, checks: [allow2, "rm -rf /"] },
      });
      expect(rejectedArr.isError).toBe(true);
      expect(fs.existsSync(path.join(tempWorkspace, "allowed-2.txt"))).toBe(false);

      // 3. dissent_adjudicate rejects unallowlisted check in checks array AND ignores global config checks
      const adjBad = await c2.callTool({
        name: "dissent_adjudicate",
        arguments: { runId, checks: [allow2, "evil-cmd"] },
      });
      expect(adjBad.isError).toBe(true);
      expect(fs.existsSync(path.join(tempWorkspace, "allowed-2.txt"))).toBe(false);

      // 4. dissent_adjudicate runs multiple allowlisted checks cleanly and ignores config checks
      const adjOk = await c2.callTool({
        name: "dissent_adjudicate",
        arguments: { runId, checks: [allow1, allow2] },
      });
      expect(adjOk.isError).toBeFalsy();
      expect((adjOk.structuredContent as any).exitCode).toBe(0);
      expect(fs.existsSync(path.join(tempWorkspace, "allowed-2.txt"))).toBe(true);
      expect(fs.existsSync(markerAuto)).toBe(false);
      expect(fs.existsSync(markerCfg)).toBe(false);
    } finally {
      await c2.close();
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});
