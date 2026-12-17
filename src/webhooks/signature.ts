import { createHmac, timingSafeEqual } from "node:crypto";

// GitHub signs every delivery: X-Hub-Signature-256: sha256=<hex HMAC of the raw body>.
// The HMAC must be computed over the exact bytes received. Parsing the JSON and
// re-serializing it can change whitespace or key order and break the signature.
export function verifySignature(rawBody: Buffer, signatureHeader: string | undefined, secret: string): boolean {
  if (!signatureHeader || !signatureHeader.startsWith("sha256=")) return false;

  const expected = Buffer.from(createHmac("sha256", secret).update(rawBody).digest("hex"), "utf8");
  const received = Buffer.from(signatureHeader.slice("sha256=".length), "utf8");

  // timingSafeEqual throws on different lengths, so check that first.
  // Constant-time comparison stops an attacker from finding the right
  // signature byte by byte from response times.
  return expected.length === received.length && timingSafeEqual(expected, received);
}
