import { describe, it, expect } from "vitest";
import { assertSafeUsername, parseStrictJwtHeader } from "./verify.js";

describe("auth input verification unit tests", () => {
  it("accepts valid alphanumeric usernames", () => {
    expect(assertSafeUsername("alice_42")).toBe("alice_42");
  });

  it("rejects SQL injection payloads in username parameter", () => {
    expect(() => assertSafeUsername("admin' OR '1'='1' --")).toThrow("Invalid username format");
    expect(() => assertSafeUsername("'; DROP TABLE users; --")).toThrow("Invalid username format");
  });

  it("rejects malformed and alg:none JWT tokens", () => {
    const algNoneHeader = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString(
      "base64url",
    );
    expect(() => parseStrictJwtHeader(`${algNoneHeader}.e30.`)).toThrow(
      "Rejected unsupported JWT algorithm: none",
    );
    expect(() => parseStrictJwtHeader("not-a-jwt-token")).toThrow("Malformed JWT structure");
  });
});
