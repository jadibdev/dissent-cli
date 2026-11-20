import path from "node:path";
import fs from "node:fs";

const DEFAULT_SECRET_PATTERNS = [
  /^\.env(\..+)?$/i,
  /.*\.(pem|key|p12|pfx|pkcs12|asc|jks)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\..*)?$/i,
  /^\.npmrc$/i,
  /^\.netrc$/i,
  /^credentials(\..*)?$/i,
  /^secrets?(\..*)?$/i,
  /^\.dockercfg$/i,
];

const KNOWN_BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".pdf",
  ".zip",
  ".tar",
  ".gz",
  ".tgz",
  ".7z",
  ".rar",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".wasm",
  ".pyc",
  ".class",
  ".jar",
  ".woff",
  ".woff2",
  ".ttf",
  ".eot",
]);

export function isSecretPath(filePath: string): boolean {
  const norm = filePath.replace(/\\/g, "/");
  const base = path.basename(norm);
  for (const regex of DEFAULT_SECRET_PATTERNS) {
    if (regex.test(base)) {
      return true;
    }
  }
  // Check if inside sensitive directories like .ssh, .gnupg
  const parts = norm.split("/");
  if (parts.includes(".ssh") || parts.includes(".gnupg")) {
    return true;
  }
  return false;
}

export function isBinaryPath(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return KNOWN_BINARY_EXTENSIONS.has(ext);
}

export function isBinaryContent(buffer: Buffer): boolean {
  const maxCheck = Math.min(buffer.length, 1024);
  for (let i = 0; i < maxCheck; i++) {
    if (buffer[i] === 0) {
      return true;
    }
  }
  return false;
}

export interface FilterSecretsOptions {
  allowSecretFiles?: string[] | undefined;
  failOnBlockedExplicit?: boolean | undefined;
}

export function filterFiles(
  filePaths: string[],
  options: FilterSecretsOptions = {},
): { allowed: string[]; blocked: string[] } {
  const allowed: string[] = [];
  const blocked: string[] = [];
  const allowGlobs = options.allowSecretFiles ?? [];

  for (const file of filePaths) {
    const isSecret = isSecretPath(file);
    const isBin = isBinaryPath(file);

    if (isSecret || isBin) {
      // Check if explicitly allowed
      const isAllowedByGlob = allowGlobs.some((g) => {
        if (g === "*" || g === "**/*") return true;
        const norm = file.replace(/\\/g, "/");
        return norm === g || norm.endsWith(g);
      });

      if (isAllowedByGlob) {
        allowed.push(file);
      } else {
        blocked.push(file);
      }
    } else {
      allowed.push(file);
    }
  }

  return { allowed, blocked };
}

export function readTextFileSafely(
  filePath: string,
  options: FilterSecretsOptions = {},
): { content: string; blocked: boolean; reason?: string } {
  if (isSecretPath(filePath)) {
    const isAllowed = (options.allowSecretFiles ?? []).some((g) => filePath.endsWith(g));
    if (!isAllowed) {
      return { content: "", blocked: true, reason: "secret-file" };
    }
  }

  if (isBinaryPath(filePath)) {
    return { content: "", blocked: true, reason: "binary-extension" };
  }

  if (!fs.existsSync(filePath)) {
    throw new Error(`File not found: ${filePath}`);
  }

  const buf = fs.readFileSync(filePath);
  if (isBinaryContent(buf)) {
    return { content: "", blocked: true, reason: "binary-content" };
  }

  return { content: buf.toString("utf8"), blocked: false };
}
