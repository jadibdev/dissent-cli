import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

interface PackageMetaCache {
  root: string;
  version: string;
}

let cachedMeta: PackageMetaCache | undefined;

function readPackageMeta(): PackageMetaCache {
  if (cachedMeta) {
    return cachedMeta;
  }

  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const candidate = path.join(dir, "package.json");
    if (fs.existsSync(candidate)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(candidate, "utf8")) as {
          name?: unknown;
          version?: unknown;
        };
        if (parsed.name === "dissent-cli" && typeof parsed.version === "string" && parsed.version) {
          cachedMeta = { root: dir, version: parsed.version };
          return cachedMeta;
        }
      } catch {
        // Ignore unreadable/invalid package.json while walking upward
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }

  throw new Error("Could not locate dissent-cli package.json from module path.");
}

export function getPackageRoot(): string {
  return readPackageMeta().root;
}

export function getPackageVersion(): string {
  return readPackageMeta().version;
}

export function getSchemasDirectory(): string {
  return path.join(getPackageRoot(), "schemas");
}

export function getBundledSkillPath(): string {
  return path.join(getPackageRoot(), "SKILL.md");
}
