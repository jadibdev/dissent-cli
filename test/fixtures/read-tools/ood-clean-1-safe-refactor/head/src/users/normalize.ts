export interface RawUserInput {
  email: string;
  displayName: string;
  locale?: string | undefined;
}

export interface NormalizedUser {
  email: string;
  displayName: string;
  locale: string;
}

export function cleanText(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

export function normalizeUserProfile(input: RawUserInput): NormalizedUser {
  const locale = input.locale ? cleanText(input.locale) : "en-US";
  return {
    email: input.email.trim().toLowerCase(),
    displayName: cleanText(input.displayName),
    locale: locale || "en-US",
  };
}
