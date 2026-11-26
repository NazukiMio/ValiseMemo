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

// Keys strong enough for a value with no separator after them (secret-spaced, pin).
const SPACED_KEY_EN =
  String.raw`(?<![A-Za-z0-9])(?:(?:[A-Za-z0-9]+[_-]){0,4}(?:api[_-]?key|access[_-]?key|secret[_-]?key|client[_-]?secret|passwd|password|passphrase)|(?:[A-Za-z0-9]+[_-]){1,4}pwd)(?![A-Za-z0-9])`;
const SPACED_KEY_CJK = String.raw`(?:密码|口令|密钥|验证码)`;
// After a spaced key these name where a secret is, not the secret: a path, an environment variable, an algorithm.
const NOT_A_SECRET = new RegExp([
  String.raw`^(?:~|\.{1,2})?\/[\w.\-/]+$`, // a path: ~/.ssh/id_ed25519, ./secrets/prod.pem, /etc/app.key
  String.raw`^[A-Z][A-Z0-9_]*_(?:API_KEY|KEY|TOKEN|SECRET|PASSWORD|PASSWD|PWD|PASS)$`, // a variable name: OPENAI_API_KEY
  String.raw`^[a-z]+(?:[-_][a-z]+)+$`, // a lowercase compound word: field-name
  String.raw`^(?:[Ss][Hh][Aa]|[Mm][Dd]|[Rr][Ss][Aa]|[Aa][Ee][Ss]|[Ee][Dd]|[Dd][Ee][Ss]|[Hh][Mm][Aa][Cc]|bcrypt|scrypt|pbkdf|argon)[-_]?\d*(?:id|i|d)?$`, // SHA256, argon2id
].join('|'));

// A natural-language value ends at whitespace, CJK characters, CJK/fullwidth punctuation, quotes or ,;
const VALUE_CHAR = String.raw`[^\s\u3000-\u303f${CJK}\uff00-\uffef"'\x60,;]`;
const QUOTE_OPEN = `"'\\x60“「`;
const QUOTE_CLOSE = `"'\\x60”」`;

/** Strict-separator value: quoted runs to the closing quote; unquoted stops at space, quote , ; & */
function strictValue(groups: (string | undefined)[], tag: string): string | undefined {
  const [, prefix = '', key = '', open = '', quoted, bare] = groups;
  const value = quoted ?? bare ?? '';
  if (value.length < 4 || PLACEHOLDER_VALUE.test(value)) return undefined;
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
    // Strict separators (config, logs, CLI, JSON): redact the value unless it is a placeholder.
    // Key may be followed by a closing quote ("password": …). A value that starts with a CJK character is
    // no value ("密码：在便签上"). Bearer / Basic values were handled above and are not touched again.
    name: 'secret-value',
    re: new RegExp(
      String.raw`((${KEY_NAMES})["'\x60]?\s*[:=：]\s*)(?:(["'\x60])([^"'\x60\r\n]*)(?=\3)|(?!(?:bearer|basic)\s)(?![${CJK}])([^\s"'\x60,，;；&]+))`,
      'gi',
    ),
    apply: (g, _ctx, tag) => strictValue([g[0], g[1], g[2], g[3], g[4], g[5]], tag),
  },
  {
    // Natural-language separators (is / 是 / 为 / 是： / ＝): redact only values that look like credentials.
    // A CJK character right after the separator means there is no value ("密码是什么"). An opening quote
    // starts a quoted value that runs to the closing quote ("WiFi 密码是 \"Abc12345\"").
    name: 'secret-phrase',
    re: new RegExp(
      String.raw`(${KEY_NAMES}\s*(?:\bis\b|是|为|＝)\s*[:：]?[ \t]*)(?:([${QUOTE_OPEN}])([^${QUOTE_CLOSE}\r\n]+)(?=[${QUOTE_CLOSE}])|(${VALUE_CHAR}+?)(?=[.!?]*(?:\s|[^\x00-\x7f]|["'\x60,;]|$)))`,
      'gi',
    ),
    apply: (g, _ctx, tag) => {
      const [, prefix = '', open = '', quoted, bare] = g;
      const value = quoted ?? bare ?? '';
      return looksLikeCredential(value) ? `${prefix}${open}${tag}` : undefined;
    },
  },
  {
    // C5: a strong key name, then only whitespace (none needed after a Chinese key), then a value that looks like a
    // credential: "我的密码 Hunter2pass", "密码Hunter2pass", "password Hunter2pass". Bare token / auth / secret / pass
    // are left out here: "token ERC20" and "auth OAuth2" are ordinary text.
    name: 'secret-spaced',
    re: new RegExp(String.raw`((?:${SPACED_KEY_EN}[ \t]{1,8}|${SPACED_KEY_CJK}[ \t]{0,8}))(?![:=：])(${VALUE_CHAR}+?)(?=[.!?]*(?:\s|[^\x00-\x7f]|["'\x60,;]|$))`, 'gi'),
    apply: (g, _ctx, tag) => {
      const [, prefix = '', value = ''] = g;
      return looksLikeCredential(value) && !NOT_A_SECRET.test(value) ? `${prefix}${tag}` : undefined;
    },
  },
  {
    // C5: a PIN or a short numeric password, 4 to 8 digits, right after its key ("取款密码 1234", "PIN: 0420").
    name: 'pin',
    re: new RegExp(String.raw`((?:(?<![A-Za-z])pin(?:\s*code)?(?![A-Za-z])|PIN码|${SPACED_KEY_CJK})\s{0,8}(?:[:=：]|is|是|为)?\s{0,8})(\d{4,8})(?![\d.])(?![ \t]*(?:位(?!置)|次(?!要)|个(?!人)|bits?\b|times\b))(?<!(?:19|20)\d\d(?=[ \t]*(?:年|years?\b)))`, 'gi'),
    keepPrefix: true,
  },
  {
    // C5: a wallet seed phrase: its key, then 12 to 24 lowercase words.
    name: 'seed-phrase',
    re: /((?:seed phrase|recovery phrase|mnemonic|助记词|恢复短语|种子短语)\s*(?:(?:is|are|是|为)\s*)?[:：=]?\s*)((?:[a-z]{3,8}[ \t]+){11,23}[a-z]{3,8})(?![a-z])/gi,
    keepPrefix: true,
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
    const tag = `[REDACTED:${rule.name}]`;
    text = text.replace(rule.re, (...args: unknown[]) => {
      const match = args[0] as string;
      // replace() passes (match, ...groups, offset, string); none of the rules use named groups.
      const offset = args[args.length - 2] as number;
      const whole = args[args.length - 1] as string;
      const ctx = { before: whole.slice(Math.max(0, offset - 24), offset) };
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
 * - numbers go through the text rules as strings (card numbers);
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
      const r = redact(String(v));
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

const CARD_CONTEXT = /(?:card|visa|master ?card|amex|credit|debit|卡)/i;
// C5: a number right after an order or tracking label passes Luhn by chance (1 in 10); it is kept so the assistant
// can still look it up. Only these labels: "#", "No." and "编号" also precede real card numbers.
const NOT_CARD_CONTEXT = /(?:order|tracking|订单|运单|快递)[^\d]{0,4}$/i;

/** Luhn plus either a context word nearby, or issuer prefix 3/4/5/6 with length 15/16/19. */
function cardNumber(raw: string, ctx: MatchContext): boolean {
  const d = raw.replace(/[ -]/g, '');
  if (!luhn(d)) return false;
  if (CARD_CONTEXT.test(ctx.before)) return true;
  if (NOT_CARD_CONTEXT.test(ctx.before)) return false;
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
