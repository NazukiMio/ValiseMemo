// Host text (05 §5.1): hosts insert system notices, cron prompts and delegated results as role=user.
// Adapters supply rules; matching text is recorded as source=host (trust medium, no tick, never a
// directive). Some host text is a wrapper around what the user really said: the rule unwraps it, the inner
// text is recorded as source=user and the shell is dropped.

export type HostMatch = { kind: 'host' } | { kind: 'unwrap'; inner: string };

export interface HostRule {
  name: string;
  test(text: string): HostMatch | null;
}

export interface Incoming {
  source: 'user' | 'host';
  /** What gets recorded: the original text for host text, the inner text for an unwrapped message. */
  content: string;
  /** Name of the rule that matched, if any. */
  rule?: string;
}

/** Text that starts with a known prefix is host text. */
export function prefixRule(name: string, prefix: string): HostRule {
  return { name, test: (t) => (t.trimStart().startsWith(prefix) ? { kind: 'host' } : null) };
}

/** Text matching `re` is a wrapper; capture group 1 is the user's own text. */
export function wrapperRule(name: string, re: RegExp): HostRule {
  return {
    name,
    test: (t) => {
      const m = re.exec(t.trim());
      return m && m[1] !== undefined ? { kind: 'unwrap', inner: m[1].trim() } : null;
    },
  };
}

export function classifyIncoming(text: string, rules: readonly HostRule[] = []): Incoming {
  for (const rule of rules) {
    const m = rule.test(text);
    if (!m) continue;
    return m.kind === 'host' ? { source: 'host', content: text, rule: rule.name } : { source: 'user', content: m.inner, rule: rule.name };
  }
  return { source: 'user', content: text };
}
