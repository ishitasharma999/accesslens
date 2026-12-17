import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from "node:crypto";

// scrypt is a deliberately slow, memory-hard hash: guessing passwords from a
// stolen hash costs an attacker real time and memory per guess.
// N = cost (CPU and memory), r = block size, p = parallelism.
const PARAMS = { N: 16384, r: 8, p: 1 };
const KEY_LENGTH = 64;

function scryptAsync(password: string, salt: Buffer, keyLength: number, options: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keyLength, options, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

// Stored format: scrypt$N$r$p$<salt base64>$<hash base64>
// Keeping the parameters next to the hash means we can raise them later and
// still verify old hashes.
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16); // unique per password, so equal passwords hash differently
  const hash = await scryptAsync(password, salt, KEY_LENGTH, PARAMS);
  return ["scrypt", PARAMS.N, PARAMS.r, PARAMS.p, salt.toString("base64"), hash.toString("base64")].join("$");
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [, n, r, p, saltB64, hashB64] = parts as [string, string, string, string, string, string];

  const expected = Buffer.from(hashB64, "base64");
  const actual = await scryptAsync(password, Buffer.from(saltB64, "base64"), expected.length, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
  });

  // timingSafeEqual takes the same time however many bytes match, so response
  // time does not leak how close a guess was.
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
