import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createDissentMcpServer, validatePathInWorkspaces } from "./mcp.js";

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
});
