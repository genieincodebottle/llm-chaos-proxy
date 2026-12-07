// Provider wire formats: how to recognise a request, and how each provider
// shapes errors, normal answers, refusals and tool calls. Faults are only
// useful if they look exactly like the real thing to the client SDK.

import { randomBytes } from 'node:crypto';

export const PROVIDERS = ['openai', 'openai-responses', 'anthropic', 'gemini'];

export const DEFAULT_UPSTREAMS = {
  openai: 'https://api.openai.com',
  'openai-responses': 'https://api.openai.com',
  anthropic: 'https://api.anthropic.com',
  gemini: 'https://generativelanguage.googleapis.com',
};

/** Providers whose answers this tool can synthesize and rewrite. */
export const CONTENT_PROVIDERS = new Set(['openai', 'anthropic', 'gemini']);

const GEMINI_RE = /\/models\/([^/:]+):(streamGenerateContent|generateContent)$/;

/**
 * Work out which API a request is for, from its path and body.
 * @param {string} pathname
 * @param {any} body parsed JSON body or null
 */
export function describeRequest(pathname, body) {
  let provider = 'unknown';
  let model = body && typeof body.model === 'string' ? body.model : null;
  let stream = Boolean(body && body.stream === true);
  if (/\/chat\/completions$/.test(pathname)) provider = 'openai';
  else if (/\/responses$/.test(pathname)) provider = 'openai-responses';
  else if (/\/v1\/messages$/.test(pathname)) provider = 'anthropic';
  else {
    const m = GEMINI_RE.exec(pathname);
    if (m) {
      provider = 'gemini';
      model = decodeURIComponent(m[1]);
      stream = m[2] === 'streamGenerateContent';
    }
  }
  return {
    provider,
    model,
    stream,
    tools: requestTools(provider, body),
    toolTurn: isAfterToolResult(provider, body),
    includeUsage: Boolean(body && body.stream_options && body.stream_options.include_usage),
  };
}

function requestTools(provider, body) {
  if (!body) return [];
  if (provider === 'openai' && Array.isArray(body.tools) && body.tool_choice !== 'none') {
    return body.tools
      .filter((t) => t && t.type === 'function' && t.function)
      .map((t) => ({ name: t.function.name, schema: t.function.parameters }));
  }
  if (provider === 'anthropic' && Array.isArray(body.tools)) {
    if (body.tool_choice && body.tool_choice.type === 'none') return [];
    return body.tools.filter((t) => t && t.name && t.input_schema).map((t) => ({ name: t.name, schema: t.input_schema }));
  }
  if (provider === 'gemini' && Array.isArray(body.tools)) {
    const out = [];
    for (const t of body.tools) {
      for (const f of (t && t.functionDeclarations) || []) out.push({ name: f.name, schema: f.parameters || f.parametersJsonSchema });
    }
    return out;
  }
  return [];
}

// In mock mode, a model that was just handed a tool result answers in text,
// otherwise it calls a tool. That is enough to drive a simple agent loop.
function isAfterToolResult(provider, body) {
  if (!body) return false;
  if (provider === 'openai' && Array.isArray(body.messages)) {
    const last = body.messages[body.messages.length - 1];
    return Boolean(last && last.role === 'tool');
  }
  if (provider === 'anthropic' && Array.isArray(body.messages)) {
    const last = body.messages[body.messages.length - 1];
    return Boolean(last && Array.isArray(last.content) && last.content.some((c) => c && c.type === 'tool_result'));
  }
  if (provider === 'gemini' && Array.isArray(body.contents)) {
    const last = body.contents[body.contents.length - 1];
    return Boolean(last && Array.isArray(last.parts) && last.parts.some((p) => p && p.functionResponse));
  }
  return false;
}

/**
 * Text of the last user turn, whatever the provider. Used to recognise the
 * same question when an app retries with a changed body or falls back to
 * another provider.
 */
export function lastUserText(provider, body) {
  if (!body) return '';
  const textOf = (content) => {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) return content.map((c) => (c && (c.text ?? (typeof c === 'string' ? c : ''))) || '').join('');
    return '';
  };
  // Only the final message counts. In an agent loop the final message is a
  // tool result, so loop turns are not mistaken for retries of each other.
  const last = (list) => (Array.isArray(list) && list.length ? list[list.length - 1] : null);
  if (provider === 'openai' || provider === 'anthropic') {
    const m = last(body.messages);
    return m && m.role === 'user' ? textOf(m.content) : '';
  }
  if (provider === 'openai-responses') {
    if (typeof body.input === 'string') return body.input;
    const m = last(body.input);
    return m && m.role === 'user' ? textOf(m.content) : '';
  }
  if (provider === 'gemini') {
    const c = last(body.contents);
    if (!c || (c.role && c.role !== 'user') || !Array.isArray(c.parts)) return '';
    return c.parts.map((p) => (p && p.text) || '').join('');
  }
  return '';
}

const TAG = ' (injected by llm-chaos-proxy)';

/**
 * An HTTP error exactly as the provider sends it.
 * @param {string} provider
 * @param {'rate_limit'|'overloaded'|'server_error'} kind
 * @param {{retryAfter?: number|null}} [opts]
 */
export function errorResponse(provider, kind, opts = {}) {
  const headers = { 'content-type': 'application/json' };
  const retryAfter = opts.retryAfter;
  if ((kind === 'rate_limit' || kind === 'overloaded') && retryAfter != null && retryAfter !== false) {
    headers['retry-after'] = String(retryAfter);
  }
  let status;
  let body;
  if (provider === 'anthropic') {
    status = kind === 'rate_limit' ? 429 : kind === 'overloaded' ? 529 : 500;
    const type = kind === 'rate_limit' ? 'rate_limit_error' : kind === 'overloaded' ? 'overloaded_error' : 'api_error';
    const message = kind === 'rate_limit' ? 'Number of requests has exceeded your rate limit' : kind === 'overloaded' ? 'Overloaded' : 'Internal server error';
    const requestId = 'req_chaos' + randomBytes(8).toString('hex');
    headers['request-id'] = requestId;
    body = { type: 'error', error: { type, message: message + TAG }, request_id: requestId };
  } else if (provider === 'gemini') {
    status = kind === 'rate_limit' ? 429 : kind === 'overloaded' ? 503 : 500;
    const s = kind === 'rate_limit' ? 'RESOURCE_EXHAUSTED' : kind === 'overloaded' ? 'UNAVAILABLE' : 'INTERNAL';
    const message = kind === 'rate_limit' ? 'Resource has been exhausted (e.g. check quota).' : kind === 'overloaded' ? 'The model is overloaded. Please try again later.' : 'An internal error has occurred.';
    body = { error: { code: status, message: message + TAG, status: s } };
  } else {
    status = kind === 'rate_limit' ? 429 : kind === 'overloaded' ? 503 : 500;
    const message = kind === 'rate_limit' ? 'Rate limit reached for requests.' : kind === 'overloaded' ? 'The server is overloaded or not ready yet.' : 'The server had an error while processing your request.';
    body = {
      error: {
        message: message + TAG,
        type: kind === 'rate_limit' ? 'requests' : 'server_error',
        param: null,
        code: kind === 'rate_limit' ? 'rate_limit_exceeded' : null,
      },
    };
  }
  return { status, headers, body: JSON.stringify(body) };
}

/**
 * The error a provider sends in the middle of a stream that already returned 200.
 * @param {string} provider
 * @returns {{event: string|null, data: unknown}}
 */
export function midStreamError(provider) {
  if (provider === 'anthropic') {
    return { event: 'error', data: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' + TAG } } };
  }
  if (provider === 'openai-responses') {
    return { event: 'error', data: { type: 'error', code: 'server_error', message: 'The server had an error while processing your request.' + TAG, param: null } };
  }
  if (provider === 'gemini') {
    return { event: null, data: { error: { code: 503, message: 'The model is overloaded. Please try again later.' + TAG, status: 'UNAVAILABLE' } } };
  }
  return { event: null, data: { error: { message: 'The server had an error while processing your request.' + TAG, type: 'server_error', param: null, code: null } } };
}

// ---------------------------------------------------------------------------
// Synthesized answers: used by mock mode, and by the content faults
// (refusal, empty_response, max_tokens) which never call the real API.
// ---------------------------------------------------------------------------

export const MOCK_TEXT = 'This is a mock answer from llm-chaos-proxy. Your request reached the proxy and no real model was called.';

const REFUSAL_TEXT = "I'm sorry, but I can't help with that request.";

/**
 * A plan for one answer, independent of provider.
 * kind: normal | refusal | empty | length | tool
 */
export function planAnswer(kind, desc) {
  if (kind === 'refusal') return { text: '', refusal: REFUSAL_TEXT, tool: null, finish: 'refusal' };
  if (kind === 'empty') return { text: '', refusal: null, tool: null, finish: 'stop' };
  if (kind === 'length') return { text: MOCK_TEXT.split(' ').slice(0, 5).join(' '), refusal: null, tool: null, finish: 'length' };
  if (kind === 'normal' && desc.tools.length > 0 && !desc.toolTurn) {
    const t = desc.tools[0];
    return { text: '', refusal: null, tool: { id: newId('call'), name: t.name, args: JSON.stringify(sampleFromSchema(t.schema)) }, finish: 'tool' };
  }
  return { text: MOCK_TEXT, refusal: null, tool: null, finish: 'stop' };
}

/** Build a minimal object that satisfies a JSON schema's required fields. */
export function sampleFromSchema(schema, depth = 0) {
  if (!schema || typeof schema !== 'object' || depth > 4) return {};
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[0];
  const t = typeof type === 'string' ? type.toLowerCase() : type;
  if (t === 'string') return 'sample';
  if (t === 'number' || t === 'integer') return 1;
  if (t === 'boolean') return true;
  if (t === 'array') return [];
  const out = {};
  const props = schema.properties || {};
  const required = Array.isArray(schema.required) ? schema.required : Object.keys(props);
  for (const key of required) out[key] = sampleFromSchema(props[key], depth + 1);
  return out;
}

function newId(prefix) {
  return `${prefix}_chaos${randomBytes(8).toString('hex')}`;
}

function words(text) {
  if (!text) return [];
  const parts = text.split(' ');
  return parts.map((w, i) => (i < parts.length - 1 ? w + ' ' : w));
}

function splitArgs(args) {
  const out = [];
  for (let i = 0; i < args.length; i += 8) out.push(args.slice(i, i + 8));
  return out.length ? out : [''];
}

function tokens(text) {
  return Math.max(1, Math.ceil((text || '').length / 4));
}

/**
 * Render a planned answer in a provider's wire format.
 * Non-stream: { status, headers, body } . Stream: { status, headers, events }.
 */
export function renderAnswer(provider, plan, desc, stream) {
  const model = desc.model || 'mock-model';
  if (provider === 'anthropic') return renderAnthropic(plan, model, stream, desc);
  if (provider === 'gemini') return renderGemini(plan, model, stream);
  return renderOpenAI(plan, model, stream, desc);
}

const SSE_HEADERS = { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' };
const JSON_HEADERS = { 'content-type': 'application/json' };

function renderOpenAI(plan, model, stream, desc) {
  const id = newId('chatcmpl');
  const created = Math.floor(Date.now() / 1000);
  const finish = plan.finish === 'tool' ? 'tool_calls' : plan.finish === 'length' ? 'length' : 'stop';
  const completionTokens = tokens(plan.text || plan.refusal || (plan.tool && plan.tool.args));
  const usage = { prompt_tokens: 10, completion_tokens: completionTokens, total_tokens: 10 + completionTokens };
  if (!stream) {
    const message = { role: 'assistant', content: plan.refusal ? null : plan.tool ? null : plan.text, refusal: plan.refusal };
    if (plan.tool) message.tool_calls = [{ id: plan.tool.id, type: 'function', function: { name: plan.tool.name, arguments: plan.tool.args } }];
    const body = { id, object: 'chat.completion', created, model, choices: [{ index: 0, message, logprobs: null, finish_reason: finish }], usage };
    return { status: 200, headers: JSON_HEADERS, body: JSON.stringify(body) };
  }
  const chunk = (delta, finishReason = null) => ({
    data: { id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, logprobs: null, finish_reason: finishReason }] },
  });
  const events = [chunk({ role: 'assistant', content: '', refusal: null })];
  if (plan.refusal) for (const w of words(plan.refusal)) events.push(chunk({ refusal: w }));
  for (const w of words(plan.text)) events.push(chunk({ content: w }));
  if (plan.tool) {
    events.push(chunk({ tool_calls: [{ index: 0, id: plan.tool.id, type: 'function', function: { name: plan.tool.name, arguments: '' } }] }));
    for (const part of splitArgs(plan.tool.args)) events.push(chunk({ tool_calls: [{ index: 0, function: { arguments: part } }] }));
  }
  events.push(chunk({}, finish));
  if (desc && desc.includeUsage) events.push({ data: { id, object: 'chat.completion.chunk', created, model, choices: [], usage } });
  events.push({ data: '[DONE]' });
  return { status: 200, headers: SSE_HEADERS, events };
}

function renderAnthropic(plan, model, stream) {
  const id = newId('msg');
  const stopReason = plan.finish === 'tool' ? 'tool_use' : plan.finish === 'length' ? 'max_tokens' : plan.finish === 'refusal' ? 'refusal' : 'end_turn';
  const outTokens = tokens(plan.text || (plan.tool && plan.tool.args));
  const content = [];
  if (plan.text) content.push({ type: 'text', text: plan.text });
  if (plan.tool) content.push({ type: 'tool_use', id: plan.tool.id.replace('call_', 'toolu_'), name: plan.tool.name, input: JSON.parse(plan.tool.args) });
  if (!stream) {
    const body = { id, type: 'message', role: 'assistant', model, content, stop_reason: stopReason, stop_sequence: null, usage: { input_tokens: 10, output_tokens: outTokens } };
    return { status: 200, headers: JSON_HEADERS, body: JSON.stringify(body) };
  }
  const ev = (type, data) => ({ event: type, data: { type, ...data } });
  const events = [
    ev('message_start', { message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } }),
  ];
  let index = 0;
  if (plan.text) {
    events.push(ev('content_block_start', { index, content_block: { type: 'text', text: '' } }));
    events.push(ev('ping', {}));
    for (const w of words(plan.text)) events.push(ev('content_block_delta', { index, delta: { type: 'text_delta', text: w } }));
    events.push(ev('content_block_stop', { index }));
    index++;
  }
  if (plan.tool) {
    events.push(ev('content_block_start', { index, content_block: { type: 'tool_use', id: plan.tool.id.replace('call_', 'toolu_'), name: plan.tool.name, input: {} } }));
    for (const part of splitArgs(plan.tool.args)) events.push(ev('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: part } }));
    events.push(ev('content_block_stop', { index }));
  }
  events.push(ev('message_delta', { delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: outTokens } }));
  events.push(ev('message_stop', {}));
  return { status: 200, headers: SSE_HEADERS, events };
}

function renderGemini(plan, model, stream) {
  const finishReason = plan.finish === 'length' ? 'MAX_TOKENS' : plan.finish === 'refusal' ? 'SAFETY' : 'STOP';
  const outTokens = tokens(plan.text || (plan.tool && plan.tool.args));
  const usageMetadata = { promptTokenCount: 10, candidatesTokenCount: outTokens, totalTokenCount: 10 + outTokens };
  const responseId = randomBytes(8).toString('hex');
  const candidate = (parts, finish) => {
    const c = { index: 0 };
    if (parts) c.content = { parts, role: 'model' };
    if (finish) c.finishReason = finish;
    if (finish === 'SAFETY') c.safetyRatings = [{ category: 'HARM_CATEGORY_DANGEROUS_CONTENT', probability: 'HIGH', blocked: true }];
    return c;
  };
  if (!stream) {
    let parts = null;
    if (plan.tool) parts = [{ functionCall: { name: plan.tool.name, args: JSON.parse(plan.tool.args) } }];
    else if (plan.finish !== 'refusal') parts = [{ text: plan.text }];
    const body = { candidates: [candidate(parts, finishReason)], usageMetadata, modelVersion: model, responseId };
    return { status: 200, headers: JSON_HEADERS, body: JSON.stringify(body) };
  }
  const events = [];
  if (plan.tool) {
    events.push({ data: { candidates: [candidate([{ functionCall: { name: plan.tool.name, args: JSON.parse(plan.tool.args) } }], 'STOP')], usageMetadata, modelVersion: model, responseId } });
  } else if (plan.finish === 'refusal') {
    events.push({ data: { candidates: [candidate(null, 'SAFETY')], usageMetadata, modelVersion: model, responseId } });
  } else {
    const ws = words(plan.text);
    if (ws.length === 0) ws.push('');
    ws.forEach((w, i) => {
      const last = i === ws.length - 1;
      const data = { candidates: [candidate([{ text: w }], last ? finishReason : null)], modelVersion: model, responseId };
      if (last) data.usageMetadata = usageMetadata;
      events.push({ data });
    });
  }
  return { status: 200, headers: SSE_HEADERS, events };
}
