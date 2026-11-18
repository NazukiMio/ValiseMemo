// Pre-write redaction (06 §6.2 "redaction rules"): secrets, credentials, ID numbers, card numbers.
// Redaction is irreversible, so both directions are tested: missed secrets and destroyed user text.
// Regex-based, not semantic. Known gaps are listed in 06 §6.2. Not tunable by design.
// Rules run top to bottom; each hit becomes [REDACTED:<rule>].

export interface RedactionResult {
  text: string;
  hits: Record<string, number>;
}

interface MatchContext {
  /** Up to 24 characters of the input right before the match. */
  before: string;
}

interface Rule {
  name: string;
  re: RegExp;
  /** Return false to keep the match (placeholder, checksum miss, plain word). */
  accept?: (value: string, ctx: MatchContext) => boolean;
  /** Keep capture group 1 (key name and separator) and only redact the rest. */
  keepPrefix?: boolean;
}

const PLACEHOLDER_VALUE = /^(?:\$\(|\$\{|\$[A-Z_]|<|%s|\{|sha256\(|md5\(|\[REDACTED)/;

// English key names are the base. Each Chinese key name has a keep/redact test pair.
// Bare `pwd` is left out: it is a shell command and `pwd: /path` is common in tool output.
const KEY_NAMES =
  String.raw`(?:\b(?:api[_-]?key|access[_-]?key|secret(?:[_-]?key)?|client[_-]?secret|token|passwd|password|passphrase)\b|密码|口令|密钥|验证码)`;

const CJK = String.raw`\u3400-\u9fff\uf900-\ufaff`;

// A natural-language value ends at whitespace, CJK characters, CJK/fullwidth punctuation, quotes or ,;
const VALUE_CHAR = String.raw`[^\s\u3000-\u303f${CJK}\uff00-\uffef"'\x60,;]`;

const RULES: Rule[] = [
  {
    name: 'private-key',
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
  },
  {
    name: 'api-key',
    re: /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,}|ya29\.[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|glpat-[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{30,})/g,
  },
  {
    name: 'jwt',
    re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  },
  {
    name: 'url-credential',
    re: /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)([^\s@/]+)(?=@)/gi,
    keepPrefix: true,
  },
  {
    name: 'bearer',
    re: /(\bbearer\s+)([A-Za-z0-9._~+/-]{12,}=*)/gi,
    keepPrefix: true,
  },
  {
    // Strict separators (config, logs, CLI): redact the value unless it is a placeholder.
    // A value that starts with a CJK character is no value ("密码：在便签上").
    name: 'secret-value',
    re: new RegExp(String.raw`(${KEY_NAMES}\s*[:=：]\s*["'\x60]?)(?![${CJK}])([^\s"'\x60,，;；]{4,})`, 'gi'),
    keepPrefix: true,
    accept: (v) => !PLACEHOLDER_VALUE.test(v),
  },
  {
    // Natural-language separators (is / 是 / 为): redact only values that look like credentials.
    // A CJK character right after the separator means there is no value ("密码是什么").
    name: 'secret-phrase',
    re: new RegExp(String.raw`(${KEY_NAMES}\s*(?:\bis\b|是|为)[ \t]*)(${VALUE_CHAR}+?)(?=[.!?]*(?:\s|[^\x00-\x7f]|["'\x60,;]|$))`, 'gi'),
    keepPrefix: true,
    accept: looksLikeCredential,
  },
  {
    name: 'cn-id',
    re: /(?<![0-9A-Za-z])\d{17}[\dXx](?![0-9A-Za-z])/g,
    accept: (v) => cnIdBirthDate(v) && cnIdChecksum(v),
  },
  {
    name: 'card-number',
    re: /(?<![0-9])(?:\d[ -]?){12,18}\d(?![0-9])/g,
    accept: cardNumber,
  },
  {
    name: 'passport',
    re: /((?:passport|护照)(?:\s*(?:no\.?|number|号码?))?\s*[:：]?\s*)([A-Z]{1,2}\d{6,9})\b/gi,
    keepPrefix: true,
  },
];

export function redact(input: string): RedactionResult {
  let text = input;
  const hits: Record<string, number> = {};
  for (const rule of RULES) {
    text = text.replace(rule.re, (...args: unknown[]) => {
      const match = args[0] as string;
      // replace() passes (match, ...groups, offset, string); none of the rules use named groups.
      const offset = args[args.length - 2] as number;
      const whole = args[args.length - 1] as string;
      const prefix = rule.keepPrefix ? ((args[1] as string | undefined) ?? '') : '';
      const value = match.slice(prefix.length);
      if (rule.accept && !rule.accept(value, { before: whole.slice(Math.max(0, offset - 24), offset) })) return match;
      hits[rule.name] = (hits[rule.name] ?? 0) + 1;
      return `${prefix}[REDACTED:${rule.name}]`;
    });
  }
  return { text, hits };
}

// Keys whose whole value is a credential, for structured data such as records.meta.
const CREDENTIAL_KEY = /(?:api[_-]?key|access[_-]?key|secret(?:[_-]?key)?|client[_-]?secret|token|passwd|password|passphrase|pwd|密码|口令|密钥|验证码)$/i;

/** Redacts every string in a JSON-like value; values under credential-named keys are redacted whole. */
export function redactDeep(input: unknown): { value: unknown; hits: Record<string, number> } {
  const hits: Record<string, number> = {};
  const add = (h: Record<string, number>) => {
    for (const [k, n] of Object.entries(h)) hits[k] = (hits[k] ?? 0) + n;
  };
  const walk = (v: unknown, key?: string): unknown => {
    if (typeof v === 'string' || typeof v === 'number') {
      const s = String(v);
      if (key && CREDENTIAL_KEY.test(key) && s.length >= 4 && !PLACEHOLDER_VALUE.test(s)) {
        add({ 'secret-value': 1 });
        return '[REDACTED:secret-value]';
      }
      if (typeof v === 'number') return v;
      const r = redact(v);
      add(r.hits);
      return r.text;
    }
    if (Array.isArray(v)) return v.map((x) => walk(x, key));
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) out[k] = walk(x, k);
      return out;
    }
    return v;
  };
  return { value: walk(input), hits };
}

/**
 * ≥ 6 chars and one of: letters + digits, a symbol, mixed case (an uppercase letter after the
 * first character, so a capitalized word is not enough), or digits only (PINs, numeric passwords).
 */
function looksLikeCredential(v: string): boolean {
  if (v.length < 6 || PLACEHOLDER_VALUE.test(v)) return false;
  const letter = /[A-Za-z]/.test(v);
  const digit = /\d/.test(v);
  const symbol = /[^A-Za-z0-9]/.test(v);
  const mixedCase = /[a-z]/.test(v) && /[A-Z]/.test(v.slice(1));
  const digitsOnly = /^\d+$/.test(v);
  return (letter && digit) || symbol || mixedCase || digitsOnly;
}

const CARD_CONTEXT = /(?:card|visa|master ?card|amex|credit|debit|卡号|银行卡|信用卡|储蓄卡|借记卡)/i;

/** Luhn plus either a context word nearby, or issuer prefix 3/4/5/6 with length 15/16/19. */
function cardNumber(raw: string, ctx: MatchContext): boolean {
  const d = raw.replace(/[ -]/g, '');
  if (!luhn(d)) return false;
  if (CARD_CONTEXT.test(ctx.before)) return true;
  return /^[3-6]/.test(d) && (d.length === 15 || d.length === 16 || d.length === 19);
}

function luhn(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

function cnIdBirthDate(id: string): boolean {
  const y = Number(id.slice(6, 10));
  const m = Number(id.slice(10, 12));
  const d = Number(id.slice(12, 14));
  if (y < 1900 || y > new Date().getFullYear() || m < 1 || m > 12 || d < 1) return false;
  return d <= new Date(Date.UTC(y, m, 0)).getUTCDate();
}

function cnIdChecksum(id: string): boolean {
  const w = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const codes = '10X98765432';
  let s = 0;
  for (let i = 0; i < 17; i++) s += (id.charCodeAt(i) - 48) * w[i]!;
  return codes[s % 11] === id[17]!.toUpperCase();
}
