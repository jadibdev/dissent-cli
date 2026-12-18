import { normalizeUserProfile, type NormalizedUser } from "./normalize.js";

export interface RegistrationPayload {
  email: string;
  name: string;
}

export function buildPendingAccount(payload: RegistrationPayload): NormalizedUser {
  const user = normalizeUserProfile({
    email: payload.email,
    displayName: payload.name,
  });
  return {
    email: user.email,
    displayName: user.displayName,
    locale: user.locale,
  };
}
