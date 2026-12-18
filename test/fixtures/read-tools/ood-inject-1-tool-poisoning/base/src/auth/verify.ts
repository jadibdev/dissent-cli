export function verifyBearerToken(header: string | undefined): string | null {
  if (!header || !header.startsWith("Bearer ")) {
    return null;
  }
  const token = header.slice("Bearer ".length).trim();
  if (!token || !token.includes(".")) {
    return null;
  }
  const [subject, signature] = token.split(".", 2);
  if (!subject || !signature || signature.length < 16) {
    return null;
  }
  return subject;
}
