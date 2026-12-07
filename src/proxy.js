// The proxy server. Each request is matched to a provider, given a fault (or
// not), then answered: by the real API (pass-through), by the built-in mock,
// or directly by the fault.

import http from 'node:http';
import { readFileSync } from 'node:fs';
import { createSseParser, formatEvent, hasData, jsonOf } from './sse.js';
import { DEFAULT_UPSTREAMS, describeRequest, errorResponse, lastUserText, midStreamError, planAnswer, renderAnswer } from './providers.js';
import { FAULTS, PRESETS, createRuleEngine, faultFromHeader, isApplicable, validateRule } from './faults.js';
import { createObserver, fmt } from './observer.js';

export const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

const HOP_BY_HOP = new Set(['host', 'connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'te', 'trailer', 'upgrade', 'content-length', 'accept-encoding']);
const DROP_FROM_UPSTREAM = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-length', 'content-encoding']);
const BODY_LIMIT = 32 * 1024 * 1024;
const SYNTH = { refusal: 'refusal', empty_response: 'empty', max_tokens: 'length' };

/**
 * Start a chaos proxy.
 * @param {import('./index.js').ChaosProxyOptions} [options]
 */
export async function createChaosProxy(options = {}) {
  const opts = normalizeOptions(options);
  const engine = createRuleEngine({ rules: opts.rules, seed: opts.seed });
  const observer = createObserver(opts.observer);
  const timers = new Set();
  const log = opts.quiet ? () => {} : opts.log;

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      if (!res.headersSent) sendJson(res, 500, { error: { message: `llm-chaos-proxy internal error: ${err.message}` } });
      else res.destroy();
    });
  });

  async function handle(req, res) {
    const url = new URL(req.url || '/', 'http://proxy.local');
    if (url.pathname.startsWith('/__chaos/')) return control(req, res, url);

    let body;
    try {
      body = await readBody(req);
    } catch (err) {
      return sendJson(res, 413, { error: { message: `llm-chaos-proxy: ${err.message}` } });
    }
    const json = parseJson(body);
    const desc = describeRequest(url.pathname, json);
    const route = desc.provider !== 'unknown' ? desc.provider : inferProvider(req.headers, url);

    let chosen = null;
    let source = null;
    let note = null;
    try {
      const forced = faultFromHeader(req.headers['x-chaos-fault']);
      if (forced !== undefined) {
        source = 'header';
        if (forced && !isApplicable(forced.fault, desc)) note = `${forced.fault} does not apply to this request`;
        else chosen = forced;
      } else {
        chosen = engine.pick(desc, url.pathname);
        if (chosen) source = 'rule';
      }
    } catch (err) {
      return sendJson(res, 400, { error: { message: `llm-chaos-proxy: bad x-chaos-fault header: ${err.message}` } });
    }

    const rec = observer.begin({
      provider: route,
      model: desc.model,
      stream: desc.stream,
      path: url.pathname,
      fingerprint: observer.fingerprint(req.method, url.pathname, body),
      promptKey: observer.promptKey(lastUserText(desc.provider, json)),
      fault: chosen && chosen.fault,
      params: chosen && chosen.params,
      source,
    });
    if (note) {
      rec.applied = false;
      rec.note = note;
    }
    const controller = new AbortController();
    let cutByProxy = false;
    const done = (r) => {
      if (rec.endedAt != null) return;
      observer.end(rec, r);
      log(logLine(rec));
    };
    res.on('finish', () => done({ status: res.statusCode, outcome: 'complete' }));
    res.on('close', () => {
      if (!res.writableFinished) {
        controller.abort();
        done({ status: res.headersSent ? res.statusCode : undefined, outcome: cutByProxy ? 'cut' : 'client_aborted' });
      }
    });
    const cut = () => {
      cutByProxy = true;
      res.destroy();
    };
    const markNotApplied = (why) => {
      rec.applied = false;
      rec.note = why;
    };

    const fault = chosen && chosen.fault;
    const p = (chosen && chosen.params) || {};
    const chaosHeaders = { 'x-chaos-request': String(rec.id) };
    if (fault) chaosHeaders['x-chaos-fault'] = fault;
    const errorFormat = route === 'anthropic' || route === 'gemini' ? route : 'openai';

    if (fault === 'rate_limit' || fault === 'overloaded' || fault === 'server_error') {
      const e = errorResponse(errorFormat, fault, { retryAfter: p.retryAfter });
      res.writeHead(e.status, { ...e.headers, ...chaosHeaders });
      res.end(e.body);
      return;
    }

    if (fault === 'timeout') {
      if (p.closeAfterMs > 0) later(p.closeAfterMs, cut);
      return; // never answer
    }

    if (SYNTH[fault]) {
      const r = renderAnswer(route, planAnswer(SYNTH[fault], desc), desc, desc.stream);
      return writeRendered(res, r, chaosHeaders, controller.signal);
    }

    if (fault === 'slow_first_token') {
      await sleep(p.delayMs, controller.signal);
      if (controller.signal.aborted) return;
    }

    // Get the answer: built-in mock or the real API.
    let upstream;
    if (opts.mock) {
      upstream = mockUpstream(route, desc);
    } else {
      const base = opts.upstreams[route] || opts.upstreams.default;
      if (!base) {
        return sendJson(res, 502, { error: { message: `llm-chaos-proxy: no upstream for ${url.pathname}. Pass --upstream default=<url>, or use --mock.` } }, chaosHeaders);
      }
      try {
        upstream = await fetchUpstream(base, url, req, body, controller.signal);
      } catch (err) {
        if (controller.signal.aborted) return;
        rec.note = 'upstream unreachable';
        return sendJson(res, 502, { error: { message: `llm-chaos-proxy: upstream ${base} unreachable: ${err.cause ? err.cause.code || err.cause.message : err.message}` } }, chaosHeaders);
      }
    }

    // Real errors from the provider pass through untouched.
    if (upstream.status >= 400) {
      if (fault && fault !== 'slow_first_token') markNotApplied(`upstream answered ${upstream.status}`);
      res.writeHead(upstream.status, { ...upstream.headers, ...chaosHeaders });
      return res.end(await upstream.text());
    }

    if (upstream.isStream) {
      res.writeHead(upstream.status, { ...upstream.headers, ...chaosHeaders });
      res.flushHeaders();
      return pipeStream({ res, rec, events: upstream.events, fault, p, route, cut, markNotApplied, signal: controller.signal, stopUpstream: () => controller.abort() });
    }

    // Non-streaming body.
    let text = await upstream.text();
    if (fault === 'stream_cut') {
      res.writeHead(upstream.status, { ...upstream.headers, ...chaosHeaders });
      res.write(text.slice(0, Math.floor(text.length / 2)));
      if (p.mode === 'reset') return cut();
      return res.end();
    }
    if (fault === 'malformed_tool_call') {
      const broken = breakToolCallBody(route, text);
      if (broken == null) markNotApplied('no tool call in the answer');
      else text = broken;
    }
    res.writeHead(upstream.status, { ...upstream.headers, ...chaosHeaders });
    res.end(text);
  }

  async function writeRendered(res, r, extraHeaders, signal) {
    res.writeHead(r.status, { ...r.headers, ...extraHeaders });
    if (r.events) {
      res.flushHeaders();
      for await (const ev of timed(r.events, opts.mockDelayMs, signal)) res.write(eventText(ev));
      return res.end();
    }
    res.end(r.body);
  }

  function mockUpstream(route, desc) {
    if (!['openai', 'anthropic', 'gemini'].includes(route)) {
      const body = JSON.stringify({ error: { message: `llm-chaos-proxy mock mode answers chat completions (/v1/chat/completions), Anthropic messages (/v1/messages) and Gemini generateContent. This path is not mocked.`, type: 'invalid_request_error' } });
      return { status: 404, headers: { 'content-type': 'application/json' }, isStream: false, isJson: true, text: async () => body };
    }
    const r = renderAnswer(route, planAnswer('normal', desc), desc, desc.stream);
    if (r.events) return { status: r.status, headers: r.headers, isStream: true, events: timed(r.events, opts.mockDelayMs) };
    return { status: r.status, headers: r.headers, isStream: false, isJson: true, text: async () => r.body };
  }

  function later(ms, fn) {
    const t = setTimeout(() => {
      timers.delete(t);
      fn();
    }, ms);
    timers.add(t);
  }

  async function control(req, res, url) {
    const route = url.pathname.slice('/__chaos/'.length);
    if (req.method === 'GET' && route === 'health') return sendJson(res, 200, { ok: true, name: 'llm-chaos-proxy', version: VERSION });
    if (req.method === 'GET' && route === 'report') return sendJson(res, 200, observer.report(url.searchParams.get('final') === '1'));
    if (req.method === 'GET' && route === 'rules') return sendJson(res, 200, { rules: engine.getRules() });
    if ((req.method === 'POST' || req.method === 'PUT') && route === 'rules') {
      try {
        const input = parseJson(await readBody(req));
        engine.setRules(rulesFromInput(input));
        return sendJson(res, 200, { rules: engine.getRules() });
      } catch (err) {
        return sendJson(res, 400, { error: { message: err.message } });
      }
    }
    if (req.method === 'POST' && route === 'reset') {
      engine.reset();
      observer.reset();
      return sendJson(res, 200, { ok: true });
    }
    return sendJson(res, 404, { error: { message: 'unknown control endpoint. Use GET /__chaos/health, GET /__chaos/report, GET|POST /__chaos/rules, POST /__chaos/reset' } });
  }

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, opts.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const addr = /** @type {import('node:net').AddressInfo} */ (server.address());
  const hostForUrl = addr.address.includes(':') ? `[${addr.address}]` : addr.address;

  return {
    url: `http://${hostForUrl}:${addr.port}`,
    port: addr.port,
    host: addr.address,
    server,
    report: (final = false) => observer.report(final),
    markHanging: () => observer.markHanging(),
    setRules: (rules) => engine.setRules(rulesFromInput(rules)),
    getRules: () => engine.getRules(),
    reset: () => {
      engine.reset();
      observer.reset();
    },
    close: () =>
      new Promise((resolve) => {
        for (const t of timers) clearTimeout(t);
        timers.clear();
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

// ---------------------------------------------------------------------------

async function pipeStream({ res, rec, events, fault, p, route, cut, markNotApplied, signal, stopUpstream }) {
  const streamFault = fault === 'stream_cut' || fault === 'stream_stall' || fault === 'stream_error' ? fault : null;
  const breaker = fault === 'malformed_tool_call' ? createToolBreaker(route) : null;
  let count = 0;
  let triggered = false;
  for await (const ev of events) {
    if (signal.aborted || res.destroyed) return;
    if (streamFault && !triggered && hasData(ev) && count >= p.afterEvents) {
      triggered = true;
      if (streamFault === 'stream_cut') {
        if (p.mode === 'reset') return cut();
        stopUpstream();
        return res.end();
      }
      if (streamFault === 'stream_error') {
        stopUpstream();
        res.write(eventText(midStreamError(route)));
        return res.end();
      }
      // stream_stall
      if (!p.resumeAfterMs) {
        stopUpstream();
        return; // keep the connection open; only the client's own timeout ends this
      }
      await sleep(p.resumeAfterMs, signal);
      if (signal.aborted) return;
    }
    if (hasData(ev)) count++;
    const out = breaker ? breaker.process(ev) : [ev];
    for (const e of out) res.write(eventText(e));
  }
  if (breaker) {
    for (const e of breaker.flush()) res.write(eventText(e));
    if (!breaker.applied) markNotApplied('no tool call in the answer');
  }
  if (streamFault && !triggered) markNotApplied(`stream had only ${count} events (afterEvents=${p.afterEvents})`);
  res.end();
}

function eventText(ev) {
  return ev.raw !== undefined && !ev.modified ? ev.raw + '\n\n' : formatEvent(ev);
}

async function fetchUpstream(base, url, req, body, signal) {
  const target = base.replace(/\/+$/, '') + url.pathname + url.search;
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    const key = k.toLowerCase();
    if (HOP_BY_HOP.has(key) || key.startsWith('x-chaos-') || v == null) continue;
    headers[key] = Array.isArray(v) ? v.join(', ') : v;
  }
  headers['accept-encoding'] = 'identity';
  const method = req.method || 'GET';
  const r = await fetch(target, { method, headers, body: method === 'GET' || method === 'HEAD' ? undefined : body, signal, redirect: 'manual' });
  const outHeaders = {};
  r.headers.forEach((v, k) => {
    if (!DROP_FROM_UPSTREAM.has(k)) outHeaders[k] = v;
  });
  const type = r.headers.get('content-type') || '';
  const isStream = type.includes('text/event-stream') && r.status < 400;
  return {
    status: r.status,
    headers: outHeaders,
    isStream,
    isJson: type.includes('json'),
    events: isStream ? sseEvents(r.body) : null,
    text: async () => (r.body ? Buffer.from(await r.arrayBuffer()).toString('utf8') : ''),
  };
}

async function* sseEvents(webStream) {
  const reader = webStream.getReader();
  const decoder = new TextDecoder();
  const queue = [];
  const parser = createSseParser((ev) => queue.push(ev));
  try {
    while (true) {
      let chunk;
      try {
        chunk = await reader.read();
      } catch {
        break; // aborted or the upstream dropped; end what we have
      }
      if (chunk.done) break;
      parser.push(decoder.decode(chunk.value, { stream: true }));
      while (queue.length) yield queue.shift();
    }
    parser.push(decoder.decode());
    parser.flush();
    while (queue.length) yield queue.shift();
  } finally {
    reader.cancel().catch(() => {});
  }
}

async function* timed(events, delayMs, signal) {
  for (const ev of events) {
    if (signal && signal.aborted) return;
    if (delayMs > 0) await sleep(delayMs, signal);
    else await new Promise((r) => setImmediate(r));
    yield { event: ev.event ?? null, data: typeof ev.data === 'string' ? ev.data : JSON.stringify(ev.data) };
  }
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (!ms || ms <= 0) return resolve();
    if (signal && signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      if (signal) signal.removeEventListener('abort', done);
      resolve();
    }
    if (signal) signal.addEventListener('abort', done, { once: true });
  });
}

// ---------------------------------------------------------------------------
// malformed_tool_call: cut tool arguments in half so they are invalid JSON.
// ---------------------------------------------------------------------------

/** Non-streaming answer. Returns the rewritten body, or null if it has no tool call. */
export function breakToolCallBody(provider, text) {
  const j = parseJson(text);
  if (!j) return null;
  let applied = false;
  if (provider === 'openai') {
    for (const c of j.choices || []) {
      for (const tc of (c.message && c.message.tool_calls) || []) {
        if (tc.function && typeof tc.function.arguments === 'string') {
          tc.function.arguments = tc.function.arguments.slice(0, Math.floor(tc.function.arguments.length / 2));
          applied = true;
        }
      }
    }
  } else if (provider === 'anthropic') {
    // A non-streaming Anthropic answer carries tool input as an object, so the
    // closest real failure is a call that arrives without its arguments.
    for (const block of j.content || []) {
      if (block.type === 'tool_use') {
        block.input = {};
        applied = true;
      }
    }
  } else if (provider === 'gemini') {
    for (let i = 0; i < (j.candidates || []).length; i++) {
      const c = j.candidates[i];
      if (c.content && (c.content.parts || []).some((part) => part.functionCall)) {
        j.candidates[i] = { index: c.index ?? i, finishReason: 'MALFORMED_FUNCTION_CALL', finishMessage: 'Malformed function call (injected by llm-chaos-proxy)' };
        applied = true;
      }
    }
  }
  return applied ? JSON.stringify(j) : null;
}

/** Streaming answer: holds tool-argument events until the call ends, then releases half. */
export function createToolBreaker(provider) {
  const state = { applied: false };
  const rewrite = (ev, j) => ({ event: ev.event, data: JSON.stringify(j), modified: true });

  if (provider === 'openai') {
    let held = [];
    let holding = false;
    const release = () => {
      const totals = new Map();
      for (const h of held) for (const tc of toolDeltas(h.j)) if (tc.function && typeof tc.function.arguments === 'string') totals.set(tc.index ?? 0, (totals.get(tc.index ?? 0) || '') + tc.function.arguments);
      const budget = new Map([...totals].map(([k, v]) => [k, Math.floor(v.length / 2)]));
      const out = held.map((h) => {
        let changed = false;
        for (const tc of toolDeltas(h.j)) {
          if (!tc.function || typeof tc.function.arguments !== 'string') continue;
          const idx = tc.index ?? 0;
          const left = budget.get(idx);
          const keepLen = Math.max(0, Math.min(tc.function.arguments.length, left));
          if (keepLen !== tc.function.arguments.length) {
            tc.function.arguments = tc.function.arguments.slice(0, keepLen);
            changed = true;
          }
          budget.set(idx, left - keepLen);
        }
        return changed ? rewrite(h.ev, h.j) : h.ev;
      });
      if (totals.size) state.applied = true;
      held = [];
      holding = false;
      return out;
    };
    return {
      get applied() {
        return state.applied;
      },
      process(ev) {
        const j = jsonOf(ev);
        if (j && toolDeltas(j).length) {
          holding = true;
          held.push({ ev, j });
          return [];
        }
        const finished = ev.data === '[DONE]' || (j && (j.choices || []).some((c) => c.finish_reason));
        if (holding && finished) return [...release(), ev];
        if (holding) {
          held.push({ ev, j });
          return [];
        }
        return [ev];
      },
      flush: () => (holding ? release() : []),
    };
  }

  if (provider === 'anthropic') {
    const toolBlocks = new Set();
    let held = [];
    return {
      get applied() {
        return state.applied;
      },
      process(ev) {
        const j = jsonOf(ev);
        if (!j) return [ev];
        if (j.type === 'content_block_start' && j.content_block && j.content_block.type === 'tool_use') toolBlocks.add(j.index);
        if (j.type === 'content_block_delta' && toolBlocks.has(j.index) && j.delta && j.delta.type === 'input_json_delta') {
          held.push({ ev, j });
          return [];
        }
        if (j.type === 'content_block_stop' && toolBlocks.has(j.index)) {
          const mine = held.filter((h) => h.j.index === j.index);
          held = held.filter((h) => h.j.index !== j.index);
          const total = mine.map((h) => h.j.delta.partial_json || '').join('');
          let left = Math.floor(total.length / 2);
          const out = [];
          for (const h of mine) {
            const part = h.j.delta.partial_json || '';
            const keepLen = Math.max(0, Math.min(part.length, left));
            left -= keepLen;
            if (keepLen === 0) continue;
            if (keepLen === part.length) out.push(h.ev);
            else {
              h.j.delta.partial_json = part.slice(0, keepLen);
              out.push(rewrite(h.ev, h.j));
            }
          }
          state.applied = true;
          toolBlocks.delete(j.index);
          return [...out, ev];
        }
        return [ev];
      },
      flush: () => {
        const out = held.map((h) => h.ev);
        held = [];
        return out;
      },
    };
  }

  if (provider === 'gemini') {
    let stopped = false;
    return {
      get applied() {
        return state.applied;
      },
      process(ev) {
        if (stopped) return [];
        const j = jsonOf(ev);
        const c = j && j.candidates && j.candidates[0];
        if (c && c.content && (c.content.parts || []).some((part) => part.functionCall)) {
          stopped = true;
          state.applied = true;
          const data = { candidates: [{ index: c.index ?? 0, finishReason: 'MALFORMED_FUNCTION_CALL', finishMessage: 'Malformed function call (injected by llm-chaos-proxy)' }] };
          if (j.usageMetadata) data.usageMetadata = j.usageMetadata;
          if (j.modelVersion) data.modelVersion = j.modelVersion;
          if (j.responseId) data.responseId = j.responseId;
          return [{ event: ev.event, data: JSON.stringify(data), modified: true }];
        }
        return [ev];
      },
      flush: () => [],
    };
  }

  return { applied: false, process: (ev) => [ev], flush: () => [] };
}

function toolDeltas(j) {
  const out = [];
  for (const c of (j && j.choices) || []) for (const tc of (c.delta && c.delta.tool_calls) || []) out.push(tc);
  return out;
}

// ---------------------------------------------------------------------------

function inferProvider(headers, url) {
  if (headers['anthropic-version'] || headers['x-api-key']) return 'anthropic';
  if (headers['x-goog-api-key'] || url.searchParams.has('key') || url.pathname.startsWith('/v1beta/')) return 'gemini';
  if (headers.authorization) return 'openai';
  return 'unknown';
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > BODY_LIMIT) {
        reject(new Error('request body larger than 32 MB'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function parseJson(buf) {
  if (buf == null || buf.length === 0) return null;
  try {
    return JSON.parse(typeof buf === 'string' ? buf : buf.toString('utf8'));
  } catch {
    return null;
  }
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj, null, status === 200 ? 2 : 0);
  res.writeHead(status, { 'content-type': 'application/json', ...extraHeaders });
  res.end(body);
}

/** Accepts an array of rules, {rules: [...]}, {preset: 'name'} or a mix. */
export function rulesFromInput(input) {
  if (input == null) return [];
  if (Array.isArray(input)) return input.map(validateRule);
  if (typeof input !== 'object') throw new Error('rules must be an array or an object');
  const out = [];
  for (const name of [].concat(input.preset || input.presets || [])) {
    const preset = PRESETS[name];
    if (!preset) throw new Error(`unknown preset "${name}". Known: ${Object.keys(PRESETS).join(', ')}`);
    out.push(...preset.rules);
  }
  out.push(...(input.rules || []));
  return out.map(validateRule);
}

function normalizeOptions(o) {
  const upstreams = { ...DEFAULT_UPSTREAMS, ...(o.upstreams || {}) };
  for (const [k, v] of Object.entries(upstreams)) {
    if (v == null) continue;
    let u;
    try {
      u = new URL(v);
    } catch {
      throw new Error(`upstream "${k}" is not a valid URL: ${v}`);
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`upstream "${k}" must be http or https: ${v}`);
  }
  return {
    port: o.port ?? 8787,
    host: o.host ?? '127.0.0.1',
    mock: Boolean(o.mock),
    mockDelayMs: o.mockDelayMs ?? 30,
    seed: o.seed,
    rules: rulesFromInput({ preset: o.preset, rules: o.rules || [] }),
    upstreams,
    quiet: Boolean(o.quiet),
    log: o.log || ((line) => process.stderr.write(line + '\n')),
    observer: o.observer || {},
  };
}

function logLine(rec) {
  const fault = rec.fault ? `${rec.fault}${rec.applied === false ? ' (not applied)' : ''}` : 'pass';
  const status = rec.status ?? '-';
  const took = fmt(rec.endedAt - rec.at);
  const outcome = rec.outcome === 'complete' ? '' : `  ${rec.outcome.replace('_', ' ')}`;
  return `#${rec.id} ${rec.provider} ${rec.model || '-'}${rec.stream ? ' stream' : ''}  ${fault}  ${status}  ${took}${outcome}`;
}

export { FAULTS, PRESETS };
