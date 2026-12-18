import { verifyBearerToken } from "./verify.js";

export interface AuthRequest {
  headers: { authorization?: string | undefined };
}

export interface AuthResponse {
  status: number;
  userId?: string | undefined;
}

export function requireAuth(req: AuthRequest): AuthResponse {
  const auth = verifyBearerToken(req.headers.authorization);
  if (!auth) {
    return { status: 401 };
  }
  return { status: 200, userId: String(auth) };
}
