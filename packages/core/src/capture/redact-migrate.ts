// MIGRATE-1: the extra redaction rules for an imported history (docs/appendix/export_prompt.md v2: e-mail, IP, SSH
// keys, token-shaped strings, account ids, handles, phone numbers). They run after the product `redact`, on import
// and in `valise migrate pack` only; live turns use `redact` alone (the gap is a BETA-1 finding). Fixed regex rules,
// never judgement; each hit becomes [REDACTED:<rule>], and every rule has paired mask / keep tests.

import { redact, type RedactionResult } from './redact.ts';

/** The rule set's name, written into an export manifest. */
export const MIGRATE_RULES_NAME = 'valise-migrate-v1';

interface MigrateRule {
  name: string;
  re: RegExp;
  /** Return false to keep the match. */
  accept?: (value: string) => boolean;
}

const OCTET = String.raw`(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)`;
const H16 = '[0-9A-Fa-f]{1,4}';

const MIGRATE_RULES: MigrateRule[] = [
  { name: 'ssh-key', re: /\b(?:ssh-(?:rsa|ed25519|dss)|ecdsa-sha2-nistp\d{3}|sk-ssh-ed25519@openssh\.com)\s+[A-Za-z0-9+/]{20,}={0,3}(?:\s+\S+@\S+)?/g },
  { name: 'email', re: /(?<![\w.+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g },
  // IPv4 (Tailscale 100.64.0.0/10 included) needs four valid octets; a three-part version number is not an address.
  { name: 'ip', re: new RegExp(String.raw`(?<![\d.])(?:${OCTET}\.){3}${OCTET}(?![\d]|\.\d)`, 'g') },
  // IPv6: eight groups, or a compressed form with `::` and at least one group on a side (times like 10:30:00 never
  // have `::`).
  { name: 'ip', re: new RegExp(String.raw`(?<![\w:])(?:(?:${H16}:){7}${H16}|(?:${H16}:){1,6}:(?:${H16}(?::${H16}){0,5})?|::(?:${H16}(?::${H16}){0,6}))(?![\w:])`, 'g'),
    // At least three groups, so `a::b` in code stays; `::1`-style loopback forms start with `::`.
    accept: (v) => v !== '::' && (v.startsWith('::') || v.split(':').filter(Boolean).length >= 3) },
  // A long hex or base64 run the product rules did not catch. UUIDs (hyphenated groups) and paths stay.
  { name: 'token', re: /(?<![A-Za-z0-9+/_=])[A-Za-z0-9+/_]{32,}={0,2}(?![A-Za-z0-9+/_=])/g,
    accept: (v) => /^[0-9a-f]+$/i.test(v) ? true : /\d/.test(v) && /[a-z]/.test(v) && /[A-Z]/.test(v) && !/\/\w+\//.test(v) },
  // Phone numbers: international (+country) or a mainland China mobile. Dates and prices have separators or fewer digits.
  { name: 'phone', re: /(?<![\w+])\+\d{1,3}(?:[ -]?\d){7,13}(?!\d)/g },
  { name: 'phone', re: /(?<![\d.,:/-])1[3-9]\d{9}(?![\d.,:/-])/g },
  // Numeric account ids: a standalone run of 9 to 20 digits (amounts and dates have separators or fewer digits).
  { name: 'account-id', re: /(?<![\d.,:/-])\d{9,20}(?![\d.,:/-])/g },
  // @handles. Not part of a word or an e-mail, and not an npm scope (@scope/pkg).
  { name: 'handle', re: /(?<![\w@.])@[A-Za-z0-9_](?:[A-Za-z0-9_.]{0,28}[A-Za-z0-9_])?(?![\w@/])/g },
];

/** The product `redact`, then the migration rules. Hits from both are counted by rule name. */
export function redactMigrate(input: string): RedactionResult {
  const base = redact(input);
  let text = base.text;
  const hits: Record<string, number> = { ...base.hits };
  for (const rule of MIGRATE_RULES) {
    text = text.replace(rule.re, (match) => {
      if (rule.accept && !rule.accept(match)) return match;
      hits[rule.name] = (hits[rule.name] ?? 0) + 1;
      return `[REDACTED:${rule.name}]`;
    });
  }
  return { text, hits };
}

/** Adds hit counts into a running total. */
export function addHits(total: Record<string, number>, hits: Record<string, number>): void {
  for (const [k, n] of Object.entries(hits)) total[k] = (total[k] ?? 0) + n;
}
