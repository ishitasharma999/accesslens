import { SignJWT } from "jose";
import { describe, expect, it } from "vitest";
import { signToken, verifyToken } from "../src/auth/jwt.js";
import { hashPassword, verifyPassword } from "../src/auth/password.js";

const SECRET = "a-test-secret-that-is-at-least-32-characters";

describe("password hashing (scrypt)", () => {
  it("verifies the right password and rejects a wrong one", async () => {
    const hash = await hashPassword("s3cret-password!");
    expect(hash).toMatch(/^scrypt\$16384\$8\$1\$/);
    expect(await verifyPassword("s3cret-password!", hash)).toBe(true);
    expect(await verifyPassword("s3cret-password?", hash)).toBe(false);
  });

  it("salts: the same password hashes differently each time", async () => {
    expect(await hashPassword("same")).not.toBe(await hashPassword("same"));
  });

  it("rejects a malformed stored hash instead of throwing", async () => {
    expect(await verifyPassword("x", "md5$abc")).toBe(false);
  });
});

describe("JWT", () => {
  it("round-trips the user id", async () => {
    const token = await signToken(42, SECRET);
    expect(await verifyToken(token, SECRET)).toEqual({ userId: 42 });
  });

  it("rejects a token signed with another secret", async () => {
    const token = await signToken(42, "another-secret-that-is-also-32-characters-long");
    expect(await verifyToken(token, SECRET)).toBeNull();
  });

  it("rejects a tampered token", async () => {
    const token = await signToken(42, SECRET);
    const [header, , signature] = token.split(".");
    const forgedPayload = Buffer.from(JSON.stringify({ sub: "1", iss: "accesslens", aud: "accesslens-api" })).toString("base64url");
    expect(await verifyToken(`${header}.${forgedPayload}.${signature}`, SECRET)).toBeNull();
  });

  it("rejects an expired token", async () => {
    const key = new TextEncoder().encode(SECRET);
    const expired = await new SignJWT({})
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("42")
      .setIssuer("accesslens")
      .setAudience("accesslens-api")
      .setIssuedAt(Math.floor(Date.now() / 1000) - 7200)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 3600)
      .sign(key);
    expect(await verifyToken(expired, SECRET)).toBeNull();
  });

  it("rejects an unsigned 'alg: none' token", async () => {
    const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
    const payload = Buffer.from(
      JSON.stringify({ sub: "42", iss: "accesslens", aud: "accesslens-api", exp: Math.floor(Date.now() / 1000) + 600 }),
    ).toString("base64url");
    expect(await verifyToken(`${header}.${payload}.`, SECRET)).toBeNull();
  });

  it("rejects garbage", async () => {
    expect(await verifyToken("not.a.jwt", SECRET)).toBeNull();
  });
});
