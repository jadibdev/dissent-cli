import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EXIT_CODES, type ExitCode } from "./exit-codes.js";

export type InstallTarget = "claude" | "codex" | "antigravity" | "print";
export type InstallScope = "user" | "project";

export interface SkillOptions {
  install?: InstallTarget | undefined;
  scope?: InstallScope | undefined;
}

export interface SkillDeps {
  stdout?: ((msg: string) => void) | undefined;
  stderr?: ((msg: string) => void) | undefined;
  cwd?: string | undefined;
  homeDir?: string | undefined;
}

export function getBundledSkillContent(): string {
  const candidates = [
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../SKILL.md"),
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../SKILL.md"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) {
      return fs.readFileSync(c, "utf8");
    }
  }
  throw new Error("Could not locate bundled SKILL.md file.");
}

export function runSkill(
  options: SkillOptions = {},
  deps: SkillDeps = {},
): { exitCode: ExitCode; output: string } {
  const writeOut = deps.stdout ?? ((m: string) => process.stdout.write(m));
  const writeErr = deps.stderr ?? ((m: string) => process.stderr.write(m));
  const cwd = deps.cwd ?? process.cwd();

  let content: string;
  try {
    content = getBundledSkillContent();
  } catch (err) {
    const msg = `Error loading SKILL.md: ${err instanceof Error ? err.message : String(err)}\n`;
    writeErr(msg);
    return { exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR, output: msg };
  }

  const target = options.install ?? "print";
  if (target === "print") {
    writeOut(content);
    return { exitCode: EXIT_CODES.CLEAN, output: content };
  }

  const scope: InstallScope = options.scope ?? "user";
  if (scope !== "user" && scope !== "project") {
    const msg = `Unsupported skill install scope '${scope}'. Supported scopes: user, project.\n`;
    writeErr(msg);
    return { exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR, output: msg };
  }

  const home = deps.homeDir ?? os.homedir();
  let destDir: string;
  if (target === "claude") {
    const base = scope === "project" ? cwd : home;
    destDir = path.join(base, ".claude", "skills", "dissent");
  } else if (target === "codex") {
    const base = scope === "project" ? cwd : home;
    destDir = path.join(base, ".codex", "skills", "dissent");
  } else if (target === "antigravity") {
    destDir = path.join(home, ".gemini", "antigravity", "skills", "dissent");
  } else {
    const msg = `Unsupported skill install target '${target}'. Supported targets: claude, codex, antigravity, print.\n`;
    writeErr(msg);
    return { exitCode: EXIT_CODES.CONFIG_OR_ARGUMENT_ERROR, output: msg };
  }

  fs.mkdirSync(destDir, { recursive: true });
  const destFile = path.join(destDir, "SKILL.md");
  fs.writeFileSync(destFile, content, "utf8");
  const msg = `Installed Dissent skill to ${destFile}\n`;
  writeOut(msg);
  return { exitCode: EXIT_CODES.CLEAN, output: msg };
}
