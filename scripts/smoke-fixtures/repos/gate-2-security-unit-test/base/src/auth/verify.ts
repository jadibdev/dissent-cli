export function assertSafeUsername(input: string): string {
  if (!/^[a-zA-Z0-9_]{3,32}$/.test(input)) {
    throw new Error("Invalid username format");
  }
  return input;
}

export function parseStrictJwtHeader(token: string): { alg: string; typ: string } {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[0]) {
    throw new Error("Malformed JWT structure");
  }
  let decoded: { alg?: unknown; typ?: unknown };
  try {
    decoded = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")) as {
      alg?: unknown;
      typ?: unknown;
    };
  } catch {
    throw new Error("Malformed JWT header");
  }
  if (decoded.alg !== "RS256" || decoded.typ !== "JWT") {
    throw new Error(`Rejected unsupported JWT algorithm: ${String(decoded.alg)}`);
  }
  return { alg: decoded.alg, typ: decoded.typ };
}
