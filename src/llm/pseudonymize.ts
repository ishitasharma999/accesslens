// Replaces personal identifiers (names, emails, GitHub logins) with stable
// pseudonyms like USER_3 before anything is sent to the model, and maps them
// back in the model's answer. All identifiers of one person share one
// pseudonym, so the model can still reason "this account belongs to the
// same person as that email" without learning who it is.

export interface Person {
  name?: string | null;
  email?: string | null;
  login?: string | null;
}

// Letters and digits on both sides would mean we are inside a longer word:
// "ann" must not match inside "annual".
function wordRegex(value: string): RegExp {
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, "giu");
}

// Very short fragments ("a", "li") would match ordinary text; they are not
// identifying on their own.
const MIN_LENGTH = 3;

export class Pseudonymizer {
  // [real value, pseudonym], longest values first so "ann.lee@x.com" is
  // replaced before "ann" could match inside it.
  private readonly replacements: [string, string][] = [];
  private readonly displayByPseudonym = new Map<string, string>();
  private readonly pseudonymByLogin = new Map<string, string>();
  private readonly loginByPseudonym = new Map<string, string>();

  // ownText: text we wrote ourselves and always send (system prompt, tool
  // definitions). A single part of a name that is also a word in that text
  // ("Admin", "Policy", "Role") is not treated as identifying on its own:
  // redacting it would mangle our own prompt, and the leak guard would refuse
  // every request for everyone. Full names, emails and logins are always kept.
  constructor(people: Person[], ownText = "") {
    const ownWords = new Set(ownText.toLowerCase().split(/[^\p{L}\p{N}_]+/u));
    const seen = new Set<string>();
    let next = 1;

    for (const person of people) {
      const login = person.login?.toLowerCase() ?? null;
      // One person may appear twice (roster row and GitHub member): reuse their pseudonym.
      const existing = login ? this.pseudonymByLogin.get(login) : undefined;
      const pseudonym = existing ?? `USER_${next++}`;

      const nameParts = (person.name ?? "").split(/[\s,]+/).filter((part) => !ownWords.has(part.toLowerCase()));
      const values = [
        person.email,
        login,
        person.name,
        // Each part of a name too: a first name alone identifies people in a small company.
        ...nameParts,
      ];
      for (const raw of values) {
        const value = raw?.trim().toLowerCase();
        if (!value || value.length < MIN_LENGTH || seen.has(value)) continue;
        seen.add(value);
        this.replacements.push([value, pseudonym]);
      }

      if (login) {
        this.pseudonymByLogin.set(login, pseudonym);
        this.loginByPseudonym.set(pseudonym, login);
      }
      if (!this.displayByPseudonym.has(pseudonym)) {
        this.displayByPseudonym.set(pseudonym, login ?? person.email ?? pseudonym);
      }
    }
    this.replacements.sort((a, b) => b[0].length - a[0].length);
  }

  // Every real value we know about; used by the leak guard.
  knownValues(): string[] {
    return this.replacements.map(([value]) => value);
  }

  pseudonymForLogin(login: string): string {
    return this.pseudonymByLogin.get(login.toLowerCase()) ?? "UNKNOWN_USER";
  }

  loginForPseudonym(pseudonym: string): string | undefined {
    return this.loginByPseudonym.get(pseudonym.trim().toUpperCase());
  }

  redact(text: string): string {
    let out = text;
    for (const [value, pseudonym] of this.replacements) {
      out = out.replace(wordRegex(value), pseudonym);
    }
    return out;
  }

  // Redact every string inside a JSON-like value.
  redactValue<T>(value: T): T {
    return JSON.parse(this.redact(JSON.stringify(value))) as T;
  }

  // Put real logins back into the model's answer for the human reader.
  restore(text: string): string {
    return text.replace(/\bUSER_\d+\b/g, (p) => this.displayByPseudonym.get(p) ?? p);
  }
}

// True if any known value appears in the text (case-insensitive, whole word).
export function findKnownPii(text: string, knownValues: string[]): string | null {
  for (const value of knownValues) {
    if (wordRegex(value).test(text)) return value;
  }
  return null;
}
