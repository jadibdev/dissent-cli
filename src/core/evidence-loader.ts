import fs from "node:fs";
import path from "node:path";
import type { JSONValue } from "ai";
import type { Evidence } from "dissent";
import type { CheckRunResult } from "./check-runner.js";

export function parsePointer(pointer: string): string[] {
  if (pointer === "" || pointer === "/") return [];
  if (!pointer.startsWith("/")) {
    throw new Error(`Invalid RFC 6901 JSON pointer '${pointer}': must start with leading '/'`);
  }
  return pointer
    .slice(1)
    .split("/")
    .map((seg) => seg.replace(/~1/g, "/").replace(/~0/g, "~"));
}

export function normalizePath(pointer: string): string {
  if (!pointer || pointer === "/") return "/";
  const tokens = parsePointer(pointer);
  return `/${tokens.map((t) => t.replace(/~/g, "~0").replace(/\//g, "~1")).join("/")}`;
}

export function createCheckEvidence(checkResult: CheckRunResult, patchSha256?: string): Evidence {
  const claims: Record<string, JSONValue> = {
    command: checkResult.command,
  };
  if (checkResult.name !== undefined) {
    claims["name"] = checkResult.name;
  }
  if (checkResult.source !== undefined) {
    claims["source"] = checkResult.source;
  }
  if (patchSha256) {
    claims["patchSha256"] = patchSha256;
  }

  const details: Record<string, JSONValue> = {
    exitCode: checkResult.exitCode,
    durationMs: checkResult.durationMs,
    stdout: checkResult.stdout,
    stderr: checkResult.stderr,
    truncated: checkResult.truncated,
  };
  if (checkResult.envMissing) {
    details["envMissing"] = true;
  }
  if (checkResult.error !== undefined) {
    details["error"] = checkResult.error;
  }

  return {
    source: "check",
    outcome: checkResult.outcome,
    claim: { scope: "artifact" },
    claims,
    details,
  };
}

const MAX_EVIDENCE_BYTES = 2 * 1024 * 1024; // 2 MB

export function loadEvidenceFile(filePath: string, cwd?: string): Evidence[] {
  const resolved = path.resolve(cwd ?? ".", filePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Evidence file not found: ${resolved}`);
  }
  const stat = fs.statSync(resolved);
  if (stat.isDirectory()) {
    throw new Error(`Evidence path is a directory, expected a JSON file: ${resolved}`);
  }
  if (stat.size > MAX_EVIDENCE_BYTES) {
    throw new Error(
      `Evidence file '${resolved}' exceeds maximum allowed size of ${MAX_EVIDENCE_BYTES} bytes (${stat.size} bytes).`,
    );
  }
  const content = fs.readFileSync(resolved, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (err) {
    throw new Error(
      `Invalid JSON in evidence file ${resolved}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (Array.isArray(parsed)) {
    return parsed as Evidence[];
  }
  if (typeof parsed === "object" && parsed !== null) {
    return [parsed as Evidence];
  }
  throw new Error(
    `Evidence file ${resolved} must contain an Evidence object or an array of Evidence objects.`,
  );
}

export function validateEvidenceAgainstPlan(
  evidenceList: Evidence[],
  planFields: Record<string, unknown>,
): { valid: Evidence[]; unbound: Array<{ evidence: Evidence; reason: string }> } {
  const valid: Evidence[] = [];
  const unbound: Array<{ evidence: Evidence; reason: string }> = [];

  const knownPaths = new Set(Object.keys(planFields));

  for (const ev of evidenceList) {
    if (ev.claim && "path" in ev.claim && typeof ev.claim.path === "string") {
      const norm = normalizePath(ev.claim.path);
      if (!knownPaths.has(norm)) {
        unbound.push({
          evidence: ev,
          reason: `unknown-path: pointer '${norm}' does not exist in schema plan fields (${Array.from(knownPaths).join(", ")})`,
        });
        continue;
      }
    }
    valid.push(ev);
  }

  return { valid, unbound };
}
