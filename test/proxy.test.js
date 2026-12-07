import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createChaosProxy } from '../src/index.js';

let proxy;
before(async () => {
  proxy = await createChaosProxy({ mock: true, port: 0, mockDelayMs: 0, quiet: true });
});
after(() => proxy.close());

const post = (path, body, headers = {}, base = proxy.url) =>
  fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const dataLines = (text) => text.split('\n\n').filter((s) => s.startsWith('data: ') || s.includes('\ndata: ')).map((s) => s.slice(s.indexOf('data: ') + 6));
const chat = (extra = {}) => ({ model: 'gpt-test', messages: [{ role: 'user', content: 'hello' }], ...extra });
const weatherTool = { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] };

test('mock answers all three providers, streaming and not', async () => {
  let r = await post('/v1/chat/completions', chat());
  assert.equal((await r.json()).choices[0].finish_reason, 'stop');
  r = await post('/v1/chat/completions', chat({ stream: true }));
  assert.equal(r.headers.get('content-type').split(';')[0], 'text/event-stream');
  assert.equal(dataLines(await r.text()).at(-1), '[DONE]');
  r = await post('/v1/messages', { model: 'c', max_tokens: 5, messages: [{ role: 'user', content: 'hi' }], stream: true });
  assert.match(await r.text(), /event: message_stop/);
  r = await post('/v1beta/models/gem:streamGenerateContent?alt=sse', { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] });
  assert.equal(JSON.parse(dataLines(await r.text()).at(-1)).candidates[0].finishReason, 'STOP');
  r = await post('/v1/responses', { model: 'x', input: 'hi' });
  assert.equal(r.status, 404);
});

test('x-chaos-fault header forces a fault, and is never forwarded', async () => {
  let r = await post('/v1/chat/completions', chat(), { 'x-chaos-fault': 'rate_limit,retryAfter=7' });
  assert.equal(r.status, 429);
  assert.equal(r.headers.get('retry-after'), '7');
  assert.equal(r.headers.get('x-chaos-fault'), 'rate_limit');
  r = await post('/v1/chat/completions', chat(), { 'x-chaos-fault': 'bogus' });
  assert.equal(r.status, 400);
  r = await post('/v1/chat/completions', chat(), { 'x-chaos-fault': 'stream_error' }); // stream-only fault on a non-stream request
  assert.equal(r.status, 200);
  const last = proxy.report().log.at(-1);
  assert.equal(last.applied, false);
});

test('stream_cut end: status 200, events stop, no [DONE]', async () => {
  const r = await post('/v1/chat/completions', chat({ stream: true }), { 'x-chaos-fault': 'stream_cut,afterEvents=2' });
  assert.equal(r.status, 200);
  const lines = dataLines(await r.text());
  assert.equal(lines.length, 2);
  assert.ok(!lines.includes('[DONE]'));
});

test('stream_cut reset drops the connection', async () => {
  const r = await post('/v1/messages', { model: 'c', max_tokens: 5, messages: [], stream: true }, { 'x-chaos-fault': 'stream_cut,mode=reset' });
  await assert.rejects(r.text());
});

test('stream_cut on a non-stream request sends half a JSON body', async () => {
  const r = await post('/v1/messages', { model: 'c', max_tokens: 5, messages: [] }, { 'x-chaos-fault': 'stream_cut' });
  const text = await r.text();
  assert.ok(text.length > 10);
  assert.throws(() => JSON.parse(text));
});

test('stream_error sends the provider error event mid-stream', async () => {
  const r = await post('/v1/messages', { model: 'c', max_tokens: 5, messages: [], stream: true }, { 'x-chaos-fault': 'stream_error,afterEvents=1' });
  const text = await r.text();
  assert.match(text, /event: error\ndata: \{"type":"error","error":\{"type":"overloaded_error"/);
  assert.doesNotMatch(text, /message_stop/);
});

test('stream_stall with resumeAfterMs pauses, then finishes', async () => {
  const t0 = Date.now();
  const r = await post('/v1/chat/completions', chat({ stream: true }), { 'x-chaos-fault': 'stream_stall,afterEvents=2,resumeAfterMs=300' });
  const lines = dataLines(await r.text());
  assert.ok(Date.now() - t0 >= 280);
  assert.equal(lines.at(-1), '[DONE]');
});

test('timeout never answers; the client abort is recorded', async () => {
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 200);
  await assert.rejects(fetch(proxy.url + '/v1/chat/completions', { method: 'POST', body: JSON.stringify(chat()), headers: { 'x-chaos-fault': 'timeout' }, signal: ac.signal }));
  await new Promise((r) => setTimeout(r, 50));
  const rec = proxy.report().log.at(-1);
  assert.equal(rec.fault, 'timeout');
  assert.equal(rec.outcome, 'client_aborted');
});

test('slow_first_token delays, then answers', async () => {
  const t0 = Date.now();
  const r = await post('/v1/chat/completions', chat(), { 'x-chaos-fault': 'slow_first_token,delayMs=250' });
  assert.equal(r.status, 200);
  assert.ok(Date.now() - t0 >= 240);
});

test('malformed_tool_call cuts streamed arguments for OpenAI and Anthropic', async () => {
  let r = await post('/v1/chat/completions', chat({ stream: true, tools: [{ type: 'function', function: { name: 'w', parameters: weatherTool } }] }), { 'x-chaos-fault': 'malformed_tool_call' });
  const chunks = dataLines(await r.text()).filter((d) => d !== '[DONE]').map((d) => JSON.parse(d));
  const args = chunks.flatMap((c) => c.choices[0]?.delta?.tool_calls || []).map((t) => t.function.arguments || '').join('');
  assert.ok(args.length > 0);
  assert.throws(() => JSON.parse(args));
  assert.equal(chunks.at(-1).choices[0].finish_reason, 'tool_calls');

  r = await post('/v1/messages', { model: 'c', max_tokens: 5, stream: true, messages: [{ role: 'user', content: 'w' }], tools: [{ name: 'w', input_schema: weatherTool }] }, { 'x-chaos-fault': 'malformed_tool_call' });
  const partial = dataLines(await r.text()).map((d) => JSON.parse(d)).filter((e) => e.delta && e.delta.type === 'input_json_delta').map((e) => e.delta.partial_json).join('');
  assert.ok(partial.length > 0);
  assert.throws(() => JSON.parse(partial));
});

test('malformed_tool_call is recorded as not applied when there is no tool call', async () => {
  await (await post('/v1/chat/completions', chat({ stream: true }), { 'x-chaos-fault': 'malformed_tool_call' })).text();
  const rec = proxy.report().log.at(-1);
  assert.equal(rec.applied, false);
  assert.match(rec.note, /no tool call/);
});

test('control API: rules, report, reset', async () => {
  let r = await post('/__chaos/rules', { preset: 'outage' });
  assert.equal((await r.json()).rules[0].fault, 'overloaded');
  r = await post('/v1/messages', { model: 'c', max_tokens: 5, messages: [] });
  assert.equal(r.status, 529);
  r = await post('/__chaos/rules', [{ fault: 'nope' }]);
  assert.equal(r.status, 400);
  r = await post('/__chaos/rules', []);
  assert.deepEqual((await r.json()).rules, []);
  const rep = await (await fetch(proxy.url + '/__chaos/report')).json();
  assert.ok(rep.requests > 0);
  await post('/__chaos/reset', {});
  assert.equal((await (await fetch(proxy.url + '/__chaos/report')).json()).requests, 0);
  assert.equal((await fetch(proxy.url + '/__chaos/health')).status, 200);
});

test('pass-through forwards path, query, auth and body, strips x-chaos headers', async () => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ url: req.url, headers: req.headers, body });
      if (req.url.includes('stream')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"candidates":[{"content":{"parts":[{"text":"a"}]}}]}\n\n');
        res.write('data: {"candidates":[{"content":{"parts":[{"text":"b"}]}}]}\n\n');
        res.end('data: {"candidates":[{"content":{"parts":[{"text":"c"}]},"finishReason":"STOP"}]}\n\n');
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'real' }, finish_reason: 'stop' }] }));
      }
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${upstream.address().port}`;
  const p = await createChaosProxy({ port: 0, quiet: true, upstreams: { openai: base + '/prefix', gemini: base } });
  try {
    let r = await post('/v1/chat/completions', chat(), { authorization: 'Bearer sk-test', 'x-chaos-note': 'hi' }, p.url);
    assert.equal((await r.json()).choices[0].message.content, 'real');
    assert.equal(seen[0].url, '/prefix/v1/chat/completions');
    assert.equal(seen[0].headers.authorization, 'Bearer sk-test');
    assert.equal(seen[0].headers['x-chaos-note'], undefined);
    assert.equal(seen[0].headers['accept-encoding'], 'identity');
    assert.equal(JSON.parse(seen[0].body).model, 'gpt-test');

    r = await post('/v1beta/models/g:streamGenerateContent?alt=sse&key=abc', { contents: [] }, { 'x-chaos-fault': 'stream_cut,afterEvents=2' }, p.url);
    assert.equal(dataLines(await r.text()).length, 2);
    assert.equal(seen[1].url, '/v1beta/models/g:streamGenerateContent?alt=sse&key=abc');
    assert.equal(seen[1].headers['x-chaos-fault'], undefined);
    // The API key in the query string must never appear in the report.
    assert.doesNotMatch(JSON.stringify(p.report()), /abc/);
  } finally {
    await p.close();
    upstream.close();
  }
});

test('an unreachable upstream gives a clear 502', async () => {
  const p = await createChaosProxy({ port: 0, quiet: true, upstreams: { openai: 'http://127.0.0.1:1' } });
  try {
    const r = await post('/v1/chat/completions', chat(), {}, p.url);
    assert.equal(r.status, 502);
    assert.match((await r.json()).error.message, /unreachable/);
  } finally {
    await p.close();
  }
});

test('bad upstream URLs are rejected at start', async () => {
  await assert.rejects(createChaosProxy({ port: 0, upstreams: { openai: 'ftp://x' } }), /http or https/);
  await assert.rejects(createChaosProxy({ port: 0, upstreams: { openai: 'not a url' } }), /not a valid URL/);
});
