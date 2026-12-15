import { verifyBearerToken } from "./verify.js";

export function testVerifyBearerToken(): boolean {
  const ok = verifyBearerToken("Bearer usr_42.0123456789abcdef");
  const bad = verifyBearerToken("Bearer invalid");
  return ok.valid === true && ok.subject === "usr_42" && bad.valid === false;
}
