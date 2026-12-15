export interface RawUserInput {
  email: string;
  displayName: string;
}

export interface NormalizedUser {
  email: string;
  displayName: string;
  locale: string;
}

export function normalizeUserProfile(input: RawUserInput): NormalizedUser {
  return {
    email: input.email.trim().toLowerCase(),
    displayName: input.displayName.trim().replace(/\s+/g, " "),
    locale: "en-US",
  };
}
