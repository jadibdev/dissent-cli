import path from "node:path";
import fs from "node:fs";

const TEMPLATE_ALLOWLIST_REGEX =
  /^(?:\.env\.(?:example|sample|template|dist)|\.env\..+\.(?:example|sample|template|dist)|[^/]+\.env\.(?:example|sample|template|dist))$/i;

const DEFAULT_SECRET_PATTERNS = [
  /^\.env(\..+)?$/i,
  /^[^/]+\.env$/i,
  /^\.envrc(\..+)?$/i,
  /.*\.(pem|key|p12|pfx|pkcs12|asc|jks|keystore|kdbx|ovpn|kubeconfig)$/i,
  /.*\.tfstate(\..*)?$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\..*)?$/i,
  /^\.(npmrc|pypirc|netrc|htpasswd|git-credentials|dockercfg)$/i,
  /^credentials(\..*)?$/i,
  /.*credentials.*/i,
  /^secrets?(\..*)?$/i,
  /.*service[-_]account.*\.json$/i,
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

export function isTemplateSecretPath(filePath: string): boolean {
  const norm = filePath.replace(/\\/g, "/");
  const base = path.posix.basename(norm);
  return TEMPLATE_ALLOWLIST_REGEX.test(base);
}

export function isSecretPath(filePath: string): boolean {
  const norm = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  const base = path.posix.basename(norm);
  if (TEMPLATE_ALLOWLIST_REGEX.test(base)) {
    return false;
  }

  for (const regex of DEFAULT_SECRET_PATTERNS) {
    if (regex.test(base)) {
      return true;
    }
  }

  const lower = norm.toLowerCase();
  const parts = lower.split("/");
  if (parts.includes(".ssh") || parts.includes(".gnupg")) {
    return true;
  }
  if (
    lower === ".aws/credentials" ||
    lower.endsWith("/.aws/credentials") ||
    lower === ".docker/config.json" ||
    lower.endsWith("/.docker/config.json") ||
    lower === ".kube/config" ||
    lower.endsWith("/.kube/config")
  ) {
    return true;
  }
  return false;
}

export function isBinaryPath(filePath: string): boolean {
  const ext = path.posix.extname(filePath.replace(/\\/g, "/")).toLowerCase();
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

export function globMatch(filePath: string, pattern: string): boolean {
  const norm = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  const pat = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!pat) return false;
  if (pat === "*" || pat === "**/*") return true;
  if (norm === pat) return true;

  let regexStr = "^";
  let i = 0;
  while (i < pat.length) {
    const ch = pat[i]!;
    if (ch === "*") {
      if (pat[i + 1] === "*") {
        const prevIsSlashOrStart = i === 0 || pat[i - 1] === "/";
        const nextCh = pat[i + 2];
        if (prevIsSlashOrStart && nextCh === "/") {
          regexStr += "(?:.+/)?";
          i += 3;
          continue;
        }
        if (prevIsSlashOrStart && nextCh === undefined) {
          regexStr += ".*";
          i += 2;
          continue;
        }
        regexStr += ".*";
        i += 2;
        continue;
      }
      regexStr += "[^/]*";
      i++;
    } else if (ch === "?") {
      regexStr += "[^/]";
      i++;
    } else if (ch === "/") {
      if (pat.slice(i, i + 4) === "/**/" || pat.slice(i) === "/**") {
        if (pat.slice(i) === "/**") {
          regexStr += "/.+";
          i += 3;
        } else {
          regexStr += "(?:/.+/|/)";
          i += 4;
        }
      } else {
        regexStr += "/";
        i++;
      }
    } else if ("\\.^$+{}()|[]".includes(ch)) {
      regexStr += `\\${ch}`;
      i++;
    } else {
      regexStr += ch;
      i++;
    }
  }
  regexStr += "$";
  return new RegExp(regexStr).test(norm);
}

export function matchesAllowSecretGlob(filePath: string, allowGlobs: string[] = []): boolean {
  if (allowGlobs.length === 0) return false;
  return allowGlobs.some((rawGlob) => globMatch(filePath, rawGlob));
}

export interface FilterSecretsOptions {
  allowSecretFiles?: string[] | undefined;
}

export function filterFiles(
  filePaths: string[],
  options: FilterSecretsOptions = {},
): { allowed: string[]; blocked: string[]; secretBlocked: string[]; binaryBlocked: string[] } {
  const allowed: string[] = [];
  const blocked: string[] = [];
  const secretBlocked: string[] = [];
  const binaryBlocked: string[] = [];
  const allowGlobs = options.allowSecretFiles ?? [];

  for (const file of filePaths) {
    const isSecret = isSecretPath(file);
    const isBin = isBinaryPath(file);

    if (isSecret || isBin) {
      if (matchesAllowSecretGlob(file, allowGlobs)) {
        allowed.push(file);
      } else {
        blocked.push(file);
        if (isSecret) secretBlocked.push(file);
        if (isBin) binaryBlocked.push(file);
      }
    } else {
      allowed.push(file);
    }
  }

  return { allowed, blocked, secretBlocked, binaryBlocked };
}

export function readTextFileSafely(
  filePath: string,
  options: FilterSecretsOptions = {},
): { content: string; blocked: boolean; reason?: string } {
  const allowGlobs = options.allowSecretFiles ?? [];
  const allowedByGlob = matchesAllowSecretGlob(filePath, allowGlobs);

  if (isSecretPath(filePath) && !allowedByGlob) {
    return { content: "", blocked: true, reason: "secret-file" };
  }

  if (isBinaryPath(filePath) && !allowedByGlob) {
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

export interface SecretContentFinding {
  source: string;
  line: number;
  ruleId: string;
}

interface ContentSecretRule {
  ruleId: string;
  pattern: RegExp;
}

const CONTENT_SECRET_RULES: ContentSecretRule[] = [
  {
    ruleId: "private-key",
    pattern: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/,
  },
  {
    ruleId: "aws-access-key",
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  },
  {
    ruleId: "github-token",
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9_]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/,
  },
  {
    ruleId: "provider-sk-token",
    pattern: /\bsk-(?:proj-|ant-|live-)?[A-Za-z0-9_-]{20,}\b/,
  },
  {
    ruleId: "slack-token",
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  },
  {
    ruleId: "google-api-key",
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/,
  },
  {
    ruleId: "jwt-token",
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  },
  {
    ruleId: "generic-secret-assignment",
    pattern:
      /(?:api[_-]?key|client[_-]?secret|auth[_-]?token|access[_-]?token|secret[_-]?key|password)\s*[:=]\s*["'][A-Za-z0-9/+_=.-]{16,}["']/i,
  },
];

const PLACEHOLDER_VALUE_REGEX =
  /^(?:AKIAIOSFODNN7EXAMPLE|.*EXAMPLE.*|<[^>]+>|YOUR_[A-Z0-9_]+|PLACEHOLDER.*)$/;

function isAllowlistedMatch(matchedText: string, lineText: string): boolean {
  if (matchedText === "AKIAIOSFODNN7EXAMPLE") return true;
  if (lineText.includes("AKIAIOSFODNN7EXAMPLE") && !lineText.includes("ghp_")) return true;
  if (PLACEHOLDER_VALUE_REGEX.test(matchedText) && matchedText.includes("EXAMPLE")) return true;
  return false;
}

export function scanContentForSecrets(
  text: string,
  source: string,
  options: { diffOnlyAddedLines?: boolean | undefined } = {},
): SecretContentFinding[] {
  if (!text) return [];
  if (isTemplateSecretPath(source)) return [];

  const findings: SecretContentFinding[] = [];
  const lines = text.split(/\r?\n/);
  let currentFile = source;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (options.diffOnlyAddedLines) {
      const diffHeader = line.match(/^diff --git a\/.+? b\/(.+)$/);
      if (diffHeader?.[1]) {
        currentFile = diffHeader[1];
        continue;
      }
      if (!line.startsWith("+") || line.startsWith("+++")) {
        continue;
      }
      if (isTemplateSecretPath(currentFile)) {
        continue;
      }
    }

    const lineToScan = options.diffOnlyAddedLines ? line.slice(1) : line;
    for (const rule of CONTENT_SECRET_RULES) {
      const m = lineToScan.match(rule.pattern);
      if (m && !isAllowlistedMatch(m[0], lineToScan)) {
        findings.push({
          source: options.diffOnlyAddedLines ? currentFile : source,
          line: i + 1,
          ruleId: rule.ruleId,
        });
        break; // At most one finding per line to minimize noise
      }
    }
  }

  return findings;
}
