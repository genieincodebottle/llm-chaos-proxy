// Watches how the client reacts to each fault: did it retry, wait as told,
// fall back to another provider, give up, or hang forever? Turns that into
// findings for the report.

import { createHash } from 'node:crypto';

const ERROR_FAULTS = new Set(['rate_limit', 'overloaded', 'server_error', 'stream_error']);
const CONTENT_FAULTS = new Set(['malformed_tool_call', 'refusal', 'empty_response', 'max_tokens']);
const HANG_FAULTS = new Set(['timeout', 'stream_stall']);

export const SEVERITY_ORDER = { high: 3, warn: 2, info: 1, ok: 0 };

/**
 * @param {{recoveryWindowMs?: number, stormAttempts?: number, hangLimitMs?: number, now?: () => number, keep?: number}} [opts]
 */
export function createObserver(opts = {}) {
  const recoveryWindowMs = opts.recoveryWindowMs ?? 15000;
  const stormAttempts = opts.stormAttempts ?? 5;
  const hangLimitMs = opts.hangLimitMs ?? 30000;
  const now = opts.now ?? (() => Date.now());
  const keep = opts.keep ?? 5000;
  const startedAt = now();
  /** @type {any[]} */
  let log = [];
  let nextId = 1;
  let dropped = 0;

  function fingerprint(method, path, body) {
    const h = createHash('sha256');
    h.update(method + ' ' + path.split('?')[0] + '\n');
    h.update(body || Buffer.alloc(0));
    return h.digest('hex').slice(0, 16);
  }

  function promptKey(text) {
    if (!text) return null;
    return createHash('sha256').update(text).digest('hex').slice(0, 16);
  }

  return {
    fingerprint,
    promptKey,
    begin(info) {
      const rec = {
        id: nextId++,
        at: now(),
        endedAt: null,
        provider: info.provider,
        model: info.model,
        stream: info.stream,
        path: info.path,
        fingerprint: info.fingerprint,
        promptKey: info.promptKey || null,
        fault: info.fault || null,
        params: info.params || null,
        source: info.source || null,
        applied: info.fault ? true : null,
        status: null,
        outcome: 'pending',
        note: null,
      };
      log.push(rec);
      if (log.length > keep) {
        log.shift();
        dropped++;
      }
      return rec;
    },
    /** @param {any} rec @param {{status?: number, outcome: string, applied?: boolean, note?: string}} r */
    end(rec, r) {
      if (rec.endedAt != null) return;
      rec.endedAt = now();
      if (r.status != null) rec.status = r.status;
      rec.outcome = r.outcome;
      if (r.applied != null) rec.applied = r.applied;
      if (r.note) rec.note = r.note;
    },
    reset() {
      log = [];
      dropped = 0;
    },
    /** Flag every open request as hung (the client process is about to be stopped). */
    markHanging() {
      for (const r of log) if (r.endedAt == null) r.hung = true;
    },
    /** Build the report. final=true means the client is done, so "no retry yet" means "never". */
    report(final = false) {
      const t = now();
      const findings = analyze(log, { recoveryWindowMs, stormAttempts, hangLimitMs, now: t, final });
      const faults = {};
      const byProvider = {};
      for (const r of log) {
        byProvider[r.provider] = (byProvider[r.provider] || 0) + 1;
        if (!r.fault) continue;
        const f = (faults[r.fault] ||= { injected: 0, notApplicable: 0 });
        if (r.applied === false) f.notApplicable++;
        else f.injected++;
      }
      findings.sort((a, b) => SEVERITY_ORDER[b.severity] - SEVERITY_ORDER[a.severity]);
      return {
        startedAt: new Date(startedAt).toISOString(),
        durationMs: t - startedAt,
        requests: log.length + dropped,
        byProvider,
        faults,
        findings,
        summary: summarize(findings),
        log: log.map((r) => ({ ...r })),
      };
    },
  };
}

function summarize(findings) {
  const s = { high: 0, warn: 0, info: 0, ok: 0 };
  for (const f of findings) s[f.severity]++;
  return s;
}

function analyze(log, cfg) {
  const findings = [];
  const byFp = new Map();
  for (const r of log) {
    if (!byFp.has(r.fingerprint)) byFp.set(r.fingerprint, []);
    byFp.get(r.fingerprint).push(r);
  }
  const ago = (r) => cfg.now - (r.endedAt ?? r.at);
  const settled = (r) => cfg.final || ago(r) >= cfg.recoveryWindowMs;

  // Fallback: the same user prompt sent to a different provider soon after a fault.
  const fallbackAfter = (r) => {
    if (!r.promptKey) return null;
    const from = r.endedAt ?? r.at;
    return log.find((o) => o.id > r.id && o.provider !== r.provider && o.promptKey === r.promptKey && o.at - from <= cfg.recoveryWindowMs) || null;
  };
  // Retry: the identical request again, or the same prompt to the same provider.
  const nextAttempt = (r) =>
    log.find((o) => o.id > r.id && (o.fingerprint === r.fingerprint || (r.promptKey && o.promptKey === r.promptKey && o.provider === r.provider))) || null;

  // Retry storms: many identical requests in a short time.
  for (const [fp, list] of byFp) {
    if (list.length < cfg.stormAttempts) continue;
    for (let i = 0; i + cfg.stormAttempts - 1 < list.length; i++) {
      const span = list[i + cfg.stormAttempts - 1].at - list[i].at;
      if (span <= 60000) {
        findings.push({
          id: 'retry_storm',
          severity: 'high',
          title: `Same request sent ${list.length} times`,
          detail: `${cfg.stormAttempts} identical ${list[0].provider} requests arrived within ${fmt(span)}. Cap retries and back off, or one bad minute at the provider multiplies your traffic and your bill.`,
          requests: list.map((r) => r.id),
          fingerprint: fp,
        });
        break;
      }
    }
  }

  for (const r of log) {
    if (!r.fault || r.applied === false) continue;
    const next = nextAttempt(r);
    const fb = fallbackAfter(r);
    const from = r.endedAt ?? r.at;
    const gap = next ? next.at - from : null;

    if (ERROR_FAULTS.has(r.fault)) {
      const retryAfter = r.params && (r.fault === 'rate_limit' || r.fault === 'overloaded') ? Number(r.params.retryAfter) : NaN;
      if (next && Number.isFinite(retryAfter) && retryAfter > 0 && gap < retryAfter * 1000 * 0.9) {
        findings.push({
          id: 'retry_after_ignored',
          severity: 'warn',
          title: `Retried ${fmt(gap)} after a ${r.fault} that said wait ${retryAfter}s`,
          detail: `Request #${r.id} got ${r.status} with retry-after: ${retryAfter}. The retry (#${next.id}) came ${fmt(gap)} later. Providers count early retries against you; honour retry-after.`,
          requests: [r.id, next.id],
        });
      } else if (next && gap < 100) {
        findings.push({
          id: 'no_backoff',
          severity: 'warn',
          title: `Retried ${fmt(gap)} after ${r.fault}, with no backoff`,
          detail: `Request #${r.id} failed with ${r.fault} and was retried as #${next.id} almost at once. Use exponential backoff with jitter.`,
          requests: [r.id, next.id],
        });
      } else if (next) {
        findings.push({ id: 'recovered_by_retry', severity: 'ok', title: `Recovered from ${r.fault} by retrying after ${fmt(gap)}`, detail: `#${r.id} -> #${next.id}`, requests: [r.id, next.id] });
      } else if (fb) {
        findings.push({ id: 'fallback_observed', severity: 'ok', title: `Fell back from ${r.provider} to ${fb.provider} after ${r.fault}`, detail: `#${r.id} -> #${fb.id}, ${fmt(fb.at - from)} later.`, requests: [r.id, fb.id] });
      } else if (settled(r)) {
        findings.push({
          id: 'no_recovery',
          severity: 'info',
          title: `No retry or fallback after ${r.fault}`,
          detail: `Request #${r.id} (${r.provider}) failed and the client did not retry or switch provider. That is fine if your app shows a clear error; check that it does.`,
          requests: [r.id],
        });
      }
      continue;
    }

    if (r.fault === 'stream_cut') {
      if (next) {
        findings.push({ id: 'recovered_by_retry', severity: 'ok', title: `Retried after a cut ${r.stream ? 'stream' : 'response'}`, detail: `#${r.id} -> #${next.id}, ${fmt(gap)} later.`, requests: [r.id, next.id] });
      } else if (fb) {
        findings.push({ id: 'fallback_observed', severity: 'ok', title: `Fell back from ${r.provider} to ${fb.provider} after a cut response`, detail: `#${r.id} -> #${fb.id}`, requests: [r.id, fb.id] });
      } else if (settled(r) && r.params && r.params.mode === 'end') {
        findings.push({
          id: 'truncated_answer_accepted',
          severity: 'high',
          title: `A ${r.stream ? 'stream' : 'response'} ended early with status 200 and the client did not react`,
          detail: r.stream
            ? `The stream stopped after ${r.params.afterEvents} events with no end marker, and the client did not retry or fall back. Your app probably used half an answer. Fix: treat a stream without finish_reason (OpenAI), message_stop (Anthropic) or finishReason (Gemini) as an error.`
            : `The client got half a JSON body and did not retry. Check that your app reports the error instead of failing silently.`,
          requests: [r.id],
        });
      } else if (settled(r)) {
        findings.push({ id: 'no_recovery', severity: 'info', title: 'No retry after a dropped connection', detail: `Request #${r.id} (${r.provider}) lost its connection mid-response and the client did not retry. Fine if your app shows an error; check that it does.`, requests: [r.id] });
      }
      continue;
    }

    if (HANG_FAULTS.has(r.fault) || r.fault === 'slow_first_token') {
      const waited = (r.endedAt ?? cfg.now) - r.at;
      if (r.hung || (r.outcome === 'pending' && waited >= cfg.hangLimitMs)) {
        findings.push({
          id: 'no_client_timeout',
          severity: 'high',
          title: `Client still waiting after ${fmt(waited)} (${r.fault})`,
          detail: `Request #${r.id} (${r.provider}) had no answer for ${fmt(waited)} and the client never gave up. Without a timeout, your users see an endless spinner. Set a request timeout and an idle timeout between stream events.`,
          requests: [r.id],
        });
      } else if (r.outcome === 'client_aborted') {
        const recovered = next ? ` and retried as #${next.id}` : fb ? ` and fell back to ${fb.provider}` : '';
        findings.push({
          id: 'client_timeout',
          severity: r.fault === 'slow_first_token' && !recovered ? 'info' : 'ok',
          title: `Client gave up after ${fmt(waited)} on ${r.fault}${recovered}`,
          detail:
            r.fault === 'slow_first_token'
              ? `The answer was coming after ${fmt(r.params.delayMs)}. Your timeout is shorter than that delay; make sure it is not shorter than a real slow answer from your model.`
              : `Your timeout works: request #${r.id} was abandoned after ${fmt(waited)}.`,
          requests: next ? [r.id, next.id] : [r.id],
        });
      }
      continue;
    }

    if (CONTENT_FAULTS.has(r.fault) && settled(r)) {
      const what = {
        malformed_tool_call: 'a tool call with broken arguments',
        refusal: 'a refusal',
        empty_response: 'an empty answer',
        max_tokens: 'an answer cut off by the token limit',
      }[r.fault];
      if (next || fb) {
        findings.push({ id: 'handled_bad_output', severity: 'ok', title: `Re-asked after ${what}`, detail: `#${r.id} -> #${(next || fb).id}`, requests: [r.id, (next || fb).id] });
      } else {
        findings.push({
          id: 'check_bad_output',
          severity: 'info',
          title: `Got ${what}; check what your app did with it`,
          detail: `Request #${r.id} (${r.provider}) returned ${what} with status 200, and the client did not ask again. Make sure your app did not crash, call a tool with missing arguments, or show a blank or half answer as final.`,
          requests: [r.id],
        });
      }
    }
  }
  return findings;
}

export function fmt(ms) {
  if (ms == null || !Number.isFinite(ms)) return '?';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)}s`;
}

const TAGS = { high: 'HIGH', warn: 'WARN', info: 'INFO', ok: ' OK ' };
const COLORS = { high: '\x1b[1;31m', warn: '\x1b[33m', info: '\x1b[36m', ok: '\x1b[32m' };

/**
 * Plain-text report for the terminal. Identical findings are shown once, with a count.
 * @param {any} rep
 * @param {{color?: boolean}} [opts]
 */
export function formatReport(rep, opts = {}) {
  const paint = (sev, text) => (opts.color ? `${COLORS[sev]}${text}\x1b[0m` : text);
  const lines = [''];
  const prov = Object.entries(rep.byProvider).map(([k, v]) => `${k} ${v}`).join(', ') || 'none';
  const faults = [];
  for (const [name, f] of Object.entries(rep.faults)) {
    if (f.injected) faults.push(`${name} x${f.injected}`);
    if (f.notApplicable) faults.push(`${name} not applicable x${f.notApplicable}`);
  }
  lines.push(`Report: ${rep.requests} requests (${prov}), faults injected: ${faults.join(', ') || 'none'}`);
  if (rep.findings.length === 0) {
    lines.push('Findings: none');
  } else {
    const groups = new Map();
    for (const f of rep.findings) {
      const key = f.severity + '|' + f.title;
      if (!groups.has(key)) groups.set(key, { ...f, count: 0, ids: [] });
      const g = groups.get(key);
      g.count++;
      g.ids.push(f.requests[0]);
    }
    for (const g of groups.values()) {
      const times = g.count > 1 ? ` (x${g.count}: requests ${g.ids.map((i) => '#' + i).join(', ')})` : '';
      lines.push(`  ${paint(g.severity, `[${TAGS[g.severity]}]`)} ${g.title}${times}`);
      if (g.severity !== 'ok') lines.push(wrap(g.detail, 9));
    }
  }
  lines.push('');
  return lines.join('\n');
}

function wrap(text, indent) {
  const width = 100 - indent;
  const out = [];
  let line = '';
  for (const word of text.split(' ')) {
    if ((line + ' ' + word).trim().length > width) {
      out.push(line);
      line = word;
    } else line = (line + ' ' + word).trim();
  }
  if (line) out.push(line);
  return out.map((l) => ' '.repeat(indent) + l).join('\n');
}
