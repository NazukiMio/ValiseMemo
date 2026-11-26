// Pre-write redaction (06 §6.2 "redaction rules"): secrets, credentials, ID numbers, card numbers.
// Redaction is irreversible, so both directions are tested: missed secrets and destroyed user text.
// Regex-based, not semantic. Known gaps are listed in 06 §6.2. Not tunable by design.
// Minimal by decision (2026-11-26): only shapes that are certain (known key prefixes, PEM, JWT, URL and header
// credentials, key: value / key=value, checksummed card and ID numbers). A secret the user writes in prose
// ("my password is …") is kept: the host already has it, and guessing rules cost more in false positives than
// they save. A reported false positive removes or narrows a rule; it never adds an exception list.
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
  /** Return false to keep the match (checksum or context miss). */
  accept?: (value: string, ctx: MatchContext) => boolean;
  /** Keep capture group 1 (key name and separator) and only redact the rest. */
  keepPrefix?: boolean;
  /**
   * Custom replacement for rules with several value shapes: gets the capture groups and returns the
   * replacement text, or undefined to keep the match. Overrides accept / keepPrefix.
   */
  apply?: (groups: (string | undefined)[], ctx: MatchContext, tag: string) => string | undefined;
}

const PLACEHOLDER_VALUE = /^(?:\$\(|\$\{|\$[A-Z_]|<|%s|\{|sha256\(|md5\(|\[REDACTED)/;

// English key names are the base. Each Chinese key name has a keep/redact test pair.
// A key may carry an identifier prefix (DB_PASSWORD, GITHUB_TOKEN, AWS_SECRET_ACCESS_KEY, access_token)
// but must end the identifier (TOKEN_COUNT, max_tokens, passport, author are not keys).
// Bare `pwd` is left out: it is a shell command and `pwd: /path` is common in tool output; X_PWD= is a key.
const KEY_EN =
  String.raw`(?<![A-Za-z0-9])(?:(?:[A-Za-z0-9]+[_-]){0,4}(?:api[_-]?key|access[_-]?key|secret[_-]?key|client[_-]?secret|secret|token|passwd|password|passphrase|pass|authorization|auth)|(?:[A-Za-z0-9]+[_-]){1,4}pwd)(?![A-Za-z0-9])`;
const KEY_NAMES = String.raw`(?:${KEY_EN}|密码|口令|密钥|验证码)`;

const CJK = String.raw`\u3400-\u9fff\uf900-\ufaff`;

// An unquoted value ends at whitespace, quotes , ; & a closing CJK quote, CJK text, and CJK punctuation (。、《》【】,
// fullwidth ！（），：；？), so the words after it stay ("密码是：abc123然后我就登录了" keeps "然后我就登录了"). Fullwidth
// letters and digits (６６６６) are part of a value, and an unclosed opening quote (“Abc12345) starts one.
const BARE_VALUE = String.raw`[^\s"'\x60,;&\u3000-\u300b\u300d\u300f-\u303f\uff01\uff08\uff09\uff0c\uff1a\uff1b\uff1f${CJK}”]+`;

/** Strict-separator value: quoted runs to the closing quote; CJK text in Chinese quotes (“忘了”) is no value. */
function strictValue(groups: (string | undefined)[], tag: string): string | undefined {
  const [, prefix = '', key = '', asciiOpen, asciiQuoted, cjkOpen, cjkQuoted, bare] = groups;
  const open = asciiOpen ?? cjkOpen ?? '';
  const value = asciiQuoted ?? cjkQuoted ?? bare ?? '';
  if (value.length < 4 || PLACEHOLDER_VALUE.test(value)) return undefined;
  if (cjkQuoted !== undefined && new RegExp(`^[${CJK}]`).test(cjkQuoted)) return undefined;
  // 06 §6.2: a token count is not a token (token: 1500, "max_tokens": 4096 never reach here as keys)
  if (/tokens?$/i.test(key) && /^\d{1,5}$/.test(value)) return undefined;
  return `${prefix}${open}${tag}`;
}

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
    // user:password@ and :password@ (empty user, e.g. redis://:pw@host)
    name: 'url-credential',
    re: /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:)([^\s@/]+)(?=@)/gi,
    keepPrefix: true,
  },
  {
    name: 'bearer',
    re: /(\bbearer\s+)([A-Za-z0-9._~+/-]{12,}=*)/gi,
    keepPrefix: true,
  },
  {
    name: 'basic-auth',
    re: /(\bauth(?:orization)?["']?\s*[:=]\s*["']?basic\s+)([A-Za-z0-9+/]{8,}={0,2})/gi,
    keepPrefix: true,
  },
  {
    // Cookie / Set-Cookie headers: everything after the separator when it holds name=value pairs.
    name: 'cookie',
    re: /(\b(?:set-)?cookie["']?\s*[:=]\s*)([^\r\n]*=[^\r\n]*)/gi,
    keepPrefix: true,
  },
  {
    // Strict separators (config, logs, CLI, JSON, and 是：/ is: / ＝ in chat): redact the value unless it is a placeholder.
    // Key may be followed by a closing quote ("password": …). Quotes may be ASCII or “”「」『』. An unquoted value, or
    // one in Chinese quotes, that starts with a CJK character is no value ("密码：在便签上", "密码是：“忘了”"). Bearer / Basic values were handled above and are not touched again.
    name: 'secret-value',
    re: new RegExp(
      String.raw`((${KEY_NAMES})["'\x60]?\s*(?:(?:是|为|\bis\b)\s*)?[:=：＝]\s*)(?:(["'\x60])([^"'\x60\r\n]*)(?=\3)|([“「『])([^“”「」『』\r\n]*)(?=[”」』])|(?!(?:bearer|basic)\s)(${BARE_VALUE}))`,
      'gi',
    ),
    apply: (g, _ctx, tag) => strictValue(g, tag),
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
];

/** `before` is context that precedes the text (a structured-data key such as credit_card_number), joined with a space. */
export function redact(input: string, before = ''): RedactionResult {
  let text = input;
  const hits: Record<string, number> = {};
  for (const rule of RULES) {
    const tag = `[REDACTED:${rule.name}]`;
    text = text.replace(rule.re, (...args: unknown[]) => {
      const match = args[0] as string;
      // replace() passes (match, ...groups, offset, string); none of the rules use named groups.
      const offset = args[args.length - 2] as number;
      const whole = args[args.length - 1] as string;
      const ctx = { before: ((before ? `${before} ` : '') + whole.slice(Math.max(0, offset - 24), offset)).slice(-24) };
      if (rule.apply) {
        const out = rule.apply(args.slice(0, -2) as (string | undefined)[], ctx, tag);
        if (out === undefined) return match;
        hits[rule.name] = (hits[rule.name] ?? 0) + 1;
        return out;
      }
      const prefix = rule.keepPrefix ? ((args[1] as string | undefined) ?? '') : '';
      const value = match.slice(prefix.length);
      if (rule.accept && !rule.accept(value, ctx)) return match;
      hits[rule.name] = (hits[rule.name] ?? 0) + 1;
      return `${prefix}${tag}`;
    });
  }
  return { text, hits };
}

// Structured data (records.meta): a key whose whole value is a credential. The key must end the identifier.
const CREDENTIAL_KEY =
  /(?:^|[^A-Za-z0-9])(?:api[_-]?key|access[_-]?key|secret(?:[_-]?key)?|client[_-]?secret|token|passwd|password|passphrase|pass|pwd|authorization|auth|cookie|密码|口令|密钥|验证码)$/i;
// CLI flags whose next argument is a credential: --password hunter2, -token abc
const CREDENTIAL_FLAG = /^--?(?:[A-Za-z0-9]+[_-])*(?:api[_-]?key|access[_-]?key|secret|client[_-]?secret|token|passwd|password|passphrase|pass|pwd|auth)$/i;

/**
 * Redacts every string (and number) in a JSON-like value (06 §6.2 "records.meta 的深层规则"):
 * - values under a credential-named key are redacted whole, and that key context is inherited by
 *   everything nested inside it;
 * - numbers go through the text rules as strings, with their key as context (card_number: 4111…);
 * - in arrays, the element after a credential flag (--password) is redacted whole.
 */
export function redactDeep(input: unknown): { value: unknown; hits: Record<string, number> } {
  const hits: Record<string, number> = {};
  const add = (h: Record<string, number>) => {
    for (const [k, n] of Object.entries(h)) hits[k] = (hits[k] ?? 0) + n;
  };
  const whole = (v: string | number, key: string | undefined): unknown => {
    const s = String(v);
    if (s.length < 4 || PLACEHOLDER_VALUE.test(s)) return v;
    if (key && /tokens?$/i.test(key) && /^\d{1,5}$/.test(s)) return v; // token counts
    add({ 'secret-value': 1 });
    return '[REDACTED:secret-value]';
  };
  const walk = (v: unknown, key: string | undefined, credential: boolean): unknown => {
    if (typeof v === 'string' || typeof v === 'number') {
      if (credential) return whole(v, key);
      const r = redact(String(v), key ?? '');
      add(r.hits);
      if (typeof v === 'number') return r.text === String(v) ? v : r.text;
      return r.text;
    }
    if (Array.isArray(v)) {
      const out: unknown[] = [];
      for (let i = 0; i < v.length; i++) {
        const x = v[i];
        const prev = v[i - 1];
        const afterFlag = typeof prev === 'string' && CREDENTIAL_FLAG.test(prev);
        out.push(afterFlag && (typeof x === 'string' || typeof x === 'number') ? whole(x, undefined) : walk(x, key, credential));
      }
      return out;
    }
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) out[k] = walk(x, k, credential || CREDENTIAL_KEY.test(k));
      return out;
    }
    return v;
  };
  return { value: walk(input, undefined, false), hits };
}

// A Luhn-valid number is not a card by itself: one random number in ten passes, and IMEIs always do. So a card number is
// masked only right after a bank-card word (at most 6 other characters, no digits, in between). A membership, canteen,
// transit, SIM or library card ("会员卡号", "饭卡", "SIM card number") is not a bank card.
// English must name the bank card too: "card number" alone is also a membership, SIM or library card.
const CARD_CONTEXT =
  /(?:银行卡|信用卡|借记卡|储蓄卡|贷记卡|银联|(?<![A-Za-z0-9])(?:credit|debit|bank)[ _-]?card(?:[ _-]?(?:number|num|no)(?![a-z]))?|(?<![A-Za-z0-9])(?:visa|master[ _-]?card|amex|american express|unionpay)(?![a-z]))[^\d]{0,6}$/i;

/** Luhn plus a bank-card word right before it. */
function cardNumber(raw: string, ctx: MatchContext): boolean {
  return luhn(raw.replace(/[ -]/g, '')) && CARD_CONTEXT.test(ctx.before);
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
