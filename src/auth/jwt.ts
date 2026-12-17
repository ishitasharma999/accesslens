import { jwtVerify, SignJWT } from "jose";

const ISSUER = "accesslens";
const AUDIENCE = "accesslens-api";
const LIFETIME = "1h";

export interface TokenClaims {
  userId: number;
}

function key(secret: string): Uint8Array {
  return new TextEncoder().encode(secret);
}

// HS256: one shared secret signs and verifies. Fine because only this service
// issues and checks tokens.
export async function signToken(userId: number, secret: string): Promise<string> {
  return new SignJWT({})
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(String(userId))
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(LIFETIME)
    .sign(key(secret));
}

// Returns null for any invalid token: bad signature, expired, wrong issuer or
// audience, or a different algorithm (pinning HS256 blocks "alg: none" tricks).
export async function verifyToken(token: string, secret: string): Promise<TokenClaims | null> {
  try {
    const { payload } = await jwtVerify(token, key(secret), {
      issuer: ISSUER,
      audience: AUDIENCE,
      algorithms: ["HS256"],
    });
    const userId = Number(payload.sub);
    return Number.isInteger(userId) && userId > 0 ? { userId } : null;
  } catch {
    return null;
  }
}
