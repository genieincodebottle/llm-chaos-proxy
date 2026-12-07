// The fault catalog, presets, and the rule engine that decides which fault
// (if any) a request gets.

import { CONTENT_PROVIDERS } from './providers.js';

/**
 * Every fault the proxy can inject.
 * scope: 'any' works on every request, 'stream' only on streaming requests.
 * content: true when the fault rewrites the answer, which needs a known provider format.
 */
export const FAULTS = {
  rate_limit: {
    scope: 'any',
    content: false,
    defaults: { retryAfter: 2 },
    summary: 'HTTP 429 in the provider format, with a retry-after header',
  },
  overloaded: {
    scope: 'any',
    content: false,
    defaults: { retryAfter: 2 },
    summary: 'Provider overloaded: Anthropic 529 overloaded_error, OpenAI and Gemini 503',
  },
  server_error: {
    scope: 'any',
    content: false,
    defaults: {},
    summary: 'HTTP 500 in the provider format',
  },
  timeout: {
    scope: 'any',
    content: false,
    defaults: { closeAfterMs: 0 },
    summary: 'Accepts the request and never answers, so your client timeout must fire (closeAfterMs drops the connection instead)',
  },
  slow_first_token: {
    scope: 'any',
    content: false,
    defaults: { delayMs: 8000 },
    summary: 'Waits delayMs before the response starts, then answers normally',
  },
  stream_cut: {
    scope: 'any',
    content: false,
    defaults: { afterEvents: 3, mode: 'end' },
    summary: 'Ends the response early with no end marker. Streams stop after afterEvents events; JSON bodies stop halfway. mode=end closes cleanly (status stays 200), mode=reset drops the connection',
  },
  stream_stall: {
    scope: 'stream',
    content: false,
    defaults: { afterEvents: 3, resumeAfterMs: 0 },
    summary: 'Stream goes silent after afterEvents events, with the connection still open (resumeAfterMs > 0 resumes it)',
  },
  stream_error: {
    scope: 'stream',
    content: false,
    defaults: { afterEvents: 3 },
    summary: 'Sends the provider error event mid-stream, after a 200 and some tokens',
  },
  malformed_tool_call: {
    scope: 'any',
    content: true,
    defaults: {},
    summary: 'Breaks the tool call: arguments cut halfway so they are invalid JSON (OpenAI; Anthropic streams), empty input (Anthropic non-streaming), finishReason MALFORMED_FUNCTION_CALL (Gemini). Applies only when the answer has a tool call',
  },
  refusal: {
    scope: 'any',
    content: true,
    defaults: {},
    summary: 'The model refuses: OpenAI refusal field, Anthropic stop_reason refusal, Gemini finishReason SAFETY. The real API is not called',
  },
  empty_response: {
    scope: 'any',
    content: true,
    defaults: {},
    summary: 'A 200 answer with no text. The real API is not called',
  },
  max_tokens: {
    scope: 'any',
    content: true,
    defaults: {},
    summary: 'A short answer cut off by the token limit: finish_reason length, stop_reason max_tokens, finishReason MAX_TOKENS. The real API is not called',
  },
};

export const PRESETS = {
  flaky: {
    summary: 'A normal bad day: some 429s, some 500s, slow starts and cut streams',
    rules: [
      { fault: 'rate_limit', probability: 0.15 },
      { fault: 'server_error', probability: 0.05 },
      { fault: 'slow_first_token', probability: 0.1, params: { delayMs: 4000 } },
      { fault: 'stream_cut', probability: 0.1, match: { stream: true } },
    ],
  },
  outage: {
    summary: 'The provider is down: every request is overloaded',
    rules: [{ fault: 'overloaded', probability: 1 }],
  },
  'rate-limited': {
    summary: 'Half of all requests hit the rate limit with retry-after 3',
    rules: [{ fault: 'rate_limit', probability: 0.5, params: { retryAfter: 3 } }],
  },
  'bad-streams': {
    summary: 'Streams that cut out, stall or error after a 200',
    rules: [
      { fault: 'stream_cut', probability: 0.3, match: { stream: true } },
      { fault: 'stream_error', probability: 0.2 },
      { fault: 'stream_stall', probability: 0.1, params: { resumeAfterMs: 30000 } },
    ],
  },
  'bad-output': {
    summary: 'Answers that arrive fine but are unusable',
    rules: [
      { fault: 'malformed_tool_call', probability: 0.3 },
      { fault: 'refusal', probability: 0.1 },
      { fault: 'empty_response', probability: 0.1 },
      { fault: 'max_tokens', probability: 0.1 },
    ],
  },
};

const RULE_KEYS = { p: 'probability', probability: 'probability', provider: 'provider', model: 'model', path: 'path', stream: 'stream', nth: 'nth', after: 'after', times: 'times' };

/**
 * Parse a compact rule spec, as used by --fault and the x-chaos-fault header:
 *   name[,key=value...]   e.g.  stream_cut,p=0.3,provider=anthropic,afterEvents=5
 * Rule keys: p|probability, provider, model, path, stream, nth, after, times.
 * Any other key is a fault parameter.
 */
export function parseFaultSpec(spec) {
  const [name, ...pairs] = String(spec).split(',').map((s) => s.trim()).filter(Boolean);
  if (!name) throw new Error('empty fault spec');
  const rule = { fault: name, params: {}, match: {} };
  for (const pair of pairs) {
    const eq = pair.indexOf('=');
    if (eq === -1) throw new Error(`fault spec "${spec}": expected key=value, got "${pair}"`);
    const key = pair.slice(0, eq).trim();
    const value = coerce(pair.slice(eq + 1).trim());
    const ruleKey = RULE_KEYS[key];
    if (ruleKey === 'provider' || ruleKey === 'model' || ruleKey === 'path' || ruleKey === 'stream') rule.match[ruleKey] = value;
    else if (ruleKey) rule[ruleKey] = value;
    else rule.params[key] = value;
  }
  return validateRule(rule);
}

function coerce(v) {
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (v !== '' && !Number.isNaN(Number(v))) return Number(v);
  return v;
}

/** Check a rule object and fill defaults. Throws on mistakes. */
export function validateRule(rule) {
  if (!rule || typeof rule !== 'object') throw new Error('rule must be an object');
  const def = FAULTS[rule.fault];
  if (!def) throw new Error(`unknown fault "${rule.fault}". Known: ${Object.keys(FAULTS).join(', ')}`);
  const p = rule.probability == null ? 1 : Number(rule.probability);
  if (!(p >= 0 && p <= 1)) throw new Error(`fault "${rule.fault}": probability must be between 0 and 1`);
  for (const k of ['nth', 'after', 'times']) {
    if (rule[k] != null && !(Number.isInteger(rule[k]) && rule[k] >= 0)) throw new Error(`fault "${rule.fault}": ${k} must be a whole number`);
  }
  const params = { ...def.defaults, ...(rule.params || {}) };
  for (const key of Object.keys(params)) {
    if (!(key in def.defaults)) throw new Error(`fault "${rule.fault}" has no parameter "${key}". Parameters: ${Object.keys(def.defaults).join(', ') || 'none'}`);
  }
  if (rule.fault === 'stream_cut' && params.mode !== 'end' && params.mode !== 'reset') throw new Error('stream_cut mode must be "end" or "reset"');
  return { fault: rule.fault, probability: p, match: { ...(rule.match || {}) }, nth: rule.nth ?? null, after: rule.after ?? 0, times: rule.times ?? null, params };
}

/** Small seeded PRNG (mulberry32), so a seed makes a chaos run repeatable. */
export function createRandom(seed) {
  let a = (seed == null ? Math.floor(Math.random() * 2 ** 32) : Number(seed)) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Can this fault apply to this request at all? */
export function isApplicable(fault, desc) {
  const def = FAULTS[fault];
  if (!def) return false;
  if (def.scope === 'stream' && !desc.stream) return false;
  if (def.content && !CONTENT_PROVIDERS.has(desc.provider)) return false;
  return true;
}

function matches(match, desc, pathname) {
  if (match.provider != null && match.provider !== desc.provider) return false;
  if (match.stream != null && Boolean(match.stream) !== desc.stream) return false;
  if (match.model != null && !(desc.model || '').includes(String(match.model))) return false;
  if (match.path != null && !pathname.includes(String(match.path))) return false;
  return true;
}

/**
 * The rule engine. Rules are checked in order; the first one that fires wins.
 * @param {{rules?: object[], seed?: number}} opts
 */
export function createRuleEngine(opts = {}) {
  let random = createRandom(opts.seed);
  let rules = [];
  const set = (list) => {
    rules = (list || []).map((r) => ({ rule: validateRule(r), seen: 0, fired: 0 }));
  };
  set(opts.rules);
  return {
    setRules: set,
    getRules: () => rules.map((r) => ({ ...r.rule, seen: r.seen, fired: r.fired })),
    reset(seed) {
      random = createRandom(seed ?? opts.seed);
      for (const r of rules) {
        r.seen = 0;
        r.fired = 0;
      }
    },
    /** @returns {{fault: string, params: object}|null} */
    pick(desc, pathname) {
      for (const r of rules) {
        const { rule } = r;
        if (!matches(rule.match, desc, pathname) || !isApplicable(rule.fault, desc)) continue;
        r.seen++;
        if (r.seen <= rule.after) continue;
        if (rule.nth && (r.seen - rule.after) % rule.nth !== 0) continue;
        if (rule.times != null && r.fired >= rule.times) continue;
        if (rule.probability < 1 && random() >= rule.probability) continue;
        r.fired++;
        return { fault: rule.fault, params: rule.params };
      }
      return null;
    },
  };
}

/** Fault forced by the x-chaos-fault request header, or undefined if none. */
export function faultFromHeader(value) {
  if (value == null || value === '') return undefined;
  const v = Array.isArray(value) ? value[0] : value;
  if (v.trim() === 'none') return null;
  const rule = parseFaultSpec(v);
  return { fault: rule.fault, params: rule.params };
}
