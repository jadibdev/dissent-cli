import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, it, expect } from "vitest";

const REPO_ROOT = process.cwd();

function extractCliErrorCodesFromSource(): string[] {
  const errorsPath = path.join(REPO_ROOT, "src", "core", "errors.ts");
  const sourceText = fs.readFileSync(errorsPath, "utf8");
  const sf = ts.createSourceFile(errorsPath, sourceText, ts.ScriptTarget.Latest, true);

  const codes: string[] = [];
  for (const stmt of sf.statements) {
    if (
      ts.isTypeAliasDeclaration(stmt) &&
      stmt.name.text === "CliErrorCode" &&
      ts.isUnionTypeNode(stmt.type)
    ) {
      for (const member of stmt.type.types) {
        if (ts.isLiteralTypeNode(member) && ts.isStringLiteral(member.literal)) {
          codes.push(member.literal.text);
        }
      }
    }
  }
  return codes;
}

function extractReadmeErrorCodeRows(): Array<{ code: string; meaning: string }> {
  const readmePath = path.join(REPO_ROOT, "README.md");
  const readme = fs.readFileSync(readmePath, "utf8");
  const sectionMatch = readme.match(/## Error Codes[^\n]*\r?\n([\s\S]*?)(?:\r?\n## |\s*$)/);
  expect(sectionMatch, "README.md must contain an Error Codes section").not.toBeNull();

  const section = sectionMatch![1]!;
  const rows: Array<{ code: string; meaning: string }> = [];
  for (const line of section.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|")) continue;
    if (/^\|\s*Code\s*\|/i.test(trimmed) || /^\|\s*-+/.test(trimmed)) continue;
    const match = trimmed.match(/^\|\s*`([^`]+)`\s*\|\s*(.+?)\s*\|$/);
    if (match) {
      rows.push({ code: match[1]!, meaning: match[2]! });
    }
  }
  return rows;
}

describe("errors.ts CliErrorCode & README.md contract", () => {
  it("documents every CliErrorCode union member in README.md with a one-line meaning", () => {
    const sourceCodes = extractCliErrorCodesFromSource();
    expect(sourceCodes.length).toBeGreaterThan(0);

    const readmeRows = extractReadmeErrorCodeRows();
    const readmeCodes = readmeRows.map((r) => r.code);

    expect(new Set(readmeCodes).size).toBe(readmeCodes.length);
    expect(readmeCodes).toEqual(sourceCodes);

    for (const row of readmeRows) {
      expect(row.meaning.trim().length, `Missing meaning for ${row.code}`).toBeGreaterThan(0);
    }
  });
});
