import { describe, expect, it } from "vitest";
import { parseCookies, serializeCookie } from "../src/lib/cookies";
import { randomBase64Url, sha256Base64Url } from "../src/lib/crypto";

describe("cookie helpers", () => {
  it("parses cookie header into key/value map", () => {
    const cookies = parseCookies("a=1; b=hello%20world");
    expect(cookies.a).toBe("1");
    expect(cookies.b).toBe("hello world");
  });

  it("serializes with secure options", () => {
    const output = serializeCookie("session", "abc", {
      maxAge: 60,
      secure: true,
      httpOnly: true,
      sameSite: "Lax",
    });

    expect(output).toContain("session=abc");
    expect(output).toContain("Max-Age=60");
    expect(output).toContain("HttpOnly");
    expect(output).toContain("Secure");
    expect(output).toContain("SameSite=Lax");
  });
});

describe("crypto helpers", () => {
  it("creates URL-safe random values", () => {
    const token = randomBase64Url(24);
    expect(token.length).toBeGreaterThan(20);
    expect(token).not.toMatch(/[+=/]/);
  });

  it("hashes pkce verifier", async () => {
    const challenge = await sha256Base64Url("verifier");
    expect(challenge).toMatch(/^[A-Za-z0-9_-]+$/);
  });
});
