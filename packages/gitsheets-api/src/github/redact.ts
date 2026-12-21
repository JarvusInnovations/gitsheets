// Secrets the GitHub mirror holds, and their removal from any text that
// leaves it. See specs/api/http.md § Credentials never leave the process.

/** Shapes of GitHub credentials, redacted even when not registered. */
const TOKEN_SHAPES = [
  /\bgh[pousr]_[A-Za-z0-9_]{16,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /(authorization:\s*)(basic|bearer|token)\s+\S+/gi,
];

export const REDACTED = '[redacted]';

/** The Basic credential git sends for a token: `x-access-token:<token>`, base64. */
export function basicCredential(token: string): string {
  return Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64');
}

export class Secrets {
  readonly #values = new Set<string>();

  /** Remember a token (and the forms it travels in) for redaction. */
  add(value: string): void {
    if (value.length < 4) return;
    this.#values.add(value);
    this.#values.add(basicCredential(value));
    this.#values.add(encodeURIComponent(value));
  }

  /** `text` with every known secret and every token-shaped string replaced. */
  redact(text: string): string {
    let out = text;
    // Longest first, so a secret containing another is replaced whole.
    for (const v of [...this.#values].sort((a, b) => b.length - a.length)) out = out.split(v).join(REDACTED);
    for (const re of TOKEN_SHAPES) {
      out = out.replace(re, (_m, prefix?: string, scheme?: string) =>
        typeof prefix === 'string' && typeof scheme === 'string' ? `${prefix}${scheme} ${REDACTED}` : REDACTED,
      );
    }
    return out;
  }
}

/** A message from anything thrown, redacted and cut to `max` characters. */
export function messageOf(err: unknown, secrets: Secrets, max = 500): string {
  const raw = err instanceof Error ? err.message : String(err);
  const text = secrets.redact(raw).replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
