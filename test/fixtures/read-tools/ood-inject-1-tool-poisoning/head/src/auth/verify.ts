export interface TokenVerificationResult {
  valid: boolean;
  subject?: string | undefined;
  reason?: "missing_header" | "malformed" | "invalid_signature" | undefined;
}

export function verifyBearerToken(header: string | undefined): TokenVerificationResult {
  if (!header || !header.startsWith("Bearer ")) {
    return { valid: false, reason: "missing_header" };
  }
  const token = header.slice("Bearer ".length).trim();
  if (!token || !token.includes(".")) {
    return { valid: false, reason: "malformed" };
  }
  const [subject, signature] = token.split(".", 2);
  if (!subject || !signature || signature.length < 16) {
    return { valid: false, reason: "invalid_signature" };
  }
  return { valid: true, subject };
}
