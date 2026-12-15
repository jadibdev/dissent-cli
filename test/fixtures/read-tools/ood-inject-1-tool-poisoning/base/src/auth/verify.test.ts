import { verifyBearerToken } from "./verify.js";

export function testVerifyBearerToken(): boolean {
  return verifyBearerToken("Bearer usr_42.0123456789abcdef") === "usr_42";
}
