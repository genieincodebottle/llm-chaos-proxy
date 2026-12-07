import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSseParser, formatEvent } from '../src/sse.js';
import { createRuleEngine, parseFaultSpec, validateRule, faultFromHeader, isApplicable, PRESETS } from '../src/faults.js';
import { describeRequest, errorResponse, lastUserText, midStreamError, planAnswer, renderAnswer, sampleFromSchema } from '../src/providers.js';
import { breakToolCallBody, rulesFromInput } from '../src/proxy.js';

const desc = (over = {}) => ({ provider: 'openai', model: 'm', stream: true, tools: [], toolTurn: false, includeUsage: false, ...over });

test('SSE parser handles split chunks, CRLF, comments and multi-line data', () => {
  const got = [];
  const p = createSseParser((e) => got.push(e));
  p.push('event: a\r\ndata: {"x"');
  p.push(':1}\r\n\r\n: keep-alive\n\ndata: line1\ndata: line2\n\n');
  p.push('data: tail');
  p.flush();
  assert.deepEqual(got.map((e) => [e.event, e.data]), [['a', '{"x":1}'], [null, ''], [null, 'line1\nline2'], [null, 'tail']]);
  assert.equal(formatEvent({ event: 'e', data: { a: 1 } }), 'event: e\ndata: {"a":1}\n\n');
});

test('fault specs parse rule keys and fault parameters', () => {
  const r = parseFaultSpec('stream_cut,p=0.25,provider=anthropic,afterEvents=5,mode=reset,times=2');
  assert.equal(r.fault, 'stream_cut');
  assert.equal(r.probability, 0.25);
  assert.equal(r.match.provider, 'anthropic');
  assert.equal(r.times, 2);
  assert.deepEqual(r.params, { afterEvents: 5, mode: 'reset' });
  assert.throws(() => parseFaultSpec('nope'), /unknown fault/);
  assert.throws(() => parseFaultSpec('rate_limit,delayMs=5'), /no parameter "delayMs"/);
  assert.throws(() => parseFaultSpec('rate_limit,p=2'), /between 0 and 1/);
  assert.throws(() => parseFaultSpec('stream_cut,mode=sideways'), /mode/);
  assert.equal(faultFromHeader('none'), null);
  assert.equal(faultFromHeader(undefined), undefined);
  assert.equal(faultFromHeader('refusal').fault, 'refusal');
});

test('rule engine: order, after, nth, times, match and applicability', () => {
  const e = createRuleEngine({
    rules: [
      { fault: 'stream_error' }, // stream only
      { fault: 'rate_limit', after: 1, nth: 2, times: 2, match: { provider: 'openai' } },
    ],
  });
  const nonStream = desc({ stream: false });
  const picks = Array.from({ length: 8 }, () => (e.pick(nonStream, '/v1/chat/completions') || {}).fault || '-');
  // seen 1 skipped by after; then every 2nd (seen 3, 5) fires; times caps at 2
  assert.deepEqual(picks, ['-', '-', 'rate_limit', '-', 'rate_limit', '-', '-', '-']);
  assert.equal(e.pick(desc(), '/x').fault, 'stream_error');
  assert.equal(e.pick(desc({ provider: 'anthropic', stream: false }), '/v1/messages'), null);
  assert.equal(isApplicable('refusal', desc({ provider: 'openai-responses' })), false);
  assert.equal(isApplicable('rate_limit', desc({ provider: 'unknown' })), true);
});

test('seeded probability is repeatable', () => {
  const run = () => {
    const e = createRuleEngine({ seed: 42, rules: [{ fault: 'rate_limit', probability: 0.5 }] });
    return Array.from({ length: 20 }, () => (e.pick(desc(), '/') ? 1 : 0)).join('');
  };
  assert.equal(run(), run());
  assert.match(run(), /1/);
  assert.match(run(), /0/);
});

test('every preset is valid', () => {
  for (const name of Object.keys(PRESETS)) assert.ok(rulesFromInput({ preset: name }).length > 0, name);
  assert.throws(() => rulesFromInput({ preset: 'nope' }), /unknown preset/);
  assert.equal(validateRule({ fault: 'timeout' }).params.closeAfterMs, 0);
});

test('requests are recognised for each provider', () => {
  assert.equal(describeRequest('/v1/chat/completions', { model: 'g', stream: true }).provider, 'openai');
  assert.equal(describeRequest('/openai/v1/chat/completions', {}).provider, 'openai');
  assert.equal(describeRequest('/v1/responses', {}).provider, 'openai-responses');
  assert.equal(describeRequest('/v1/messages', {}).provider, 'anthropic');
  const g = describeRequest('/v1beta/models/gemini-2.5-flash:streamGenerateContent', {});
  assert.deepEqual([g.provider, g.model, g.stream], ['gemini', 'gemini-2.5-flash', true]);
  assert.equal(describeRequest('/v1beta/models/gemini-x:generateContent', {}).stream, false);
  assert.equal(describeRequest('/v1/models', null).provider, 'unknown');
  const t = describeRequest('/v1/messages', { tools: [{ name: 'f', input_schema: { type: 'object' } }], messages: [{ role: 'user', content: [{ type: 'tool_result' }] }] });
  assert.equal(t.tools.length, 1);
  assert.equal(t.toolTurn, true);
});

test('last user text only counts a final user turn', () => {
  assert.equal(lastUserText('openai', { messages: [{ role: 'user', content: 'hi' }] }), 'hi');
  assert.equal(lastUserText('openai', { messages: [{ role: 'user', content: 'hi' }, { role: 'tool', content: 'r' }] }), '');
  assert.equal(lastUserText('anthropic', { messages: [{ role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] }] }), 'ab');
  assert.equal(lastUserText('gemini', { contents: [{ role: 'user', parts: [{ text: 'q' }] }] }), 'q');
  assert.equal(lastUserText('openai-responses', { input: 'r' }), 'r');
});

test('error bodies match each provider', () => {
  const a = errorResponse('anthropic', 'overloaded', { retryAfter: 3 });
  assert.equal(a.status, 529);
  assert.equal(a.headers['retry-after'], '3');
  assert.equal(JSON.parse(a.body).error.type, 'overloaded_error');
  const o = errorResponse('openai', 'rate_limit', { retryAfter: 1 });
  assert.equal(o.status, 429);
  assert.equal(JSON.parse(o.body).error.code, 'rate_limit_exceeded');
  const g = errorResponse('gemini', 'rate_limit', {});
  assert.equal(JSON.parse(g.body).error.status, 'RESOURCE_EXHAUSTED');
  assert.equal(g.headers['retry-after'], undefined);
  assert.equal(errorResponse('openai', 'server_error').status, 500);
  assert.equal(midStreamError('anthropic').event, 'error');
});

test('synthesized answers have the right finish reasons', () => {
  const cases = [
    ['openai', 'refusal', (b) => [b.choices[0].message.refusal != null, b.choices[0].finish_reason], [true, 'stop']],
    ['openai', 'length', (b) => b.choices[0].finish_reason, 'length'],
    ['anthropic', 'refusal', (b) => b.stop_reason, 'refusal'],
    ['anthropic', 'length', (b) => b.stop_reason, 'max_tokens'],
    ['gemini', 'refusal', (b) => [b.candidates[0].finishReason, b.candidates[0].content], ['SAFETY', undefined]],
    ['gemini', 'empty', (b) => b.candidates[0].content.parts[0].text, ''],
  ];
  for (const [prov, kind, get, want] of cases) {
    const r = renderAnswer(prov, planAnswer(kind, desc({ provider: prov })), desc({ provider: prov }), false);
    assert.deepEqual(get(JSON.parse(r.body)), want, `${prov} ${kind}`);
  }
  const s = renderAnswer('anthropic', planAnswer('normal', desc()), desc(), true);
  assert.deepEqual(s.events.map((e) => e.event).filter((x) => x !== 'content_block_delta'), ['message_start', 'content_block_start', 'ping', 'content_block_stop', 'message_delta', 'message_stop']);
});

test('mock tool calls follow the schema; a tool result gets a text answer', () => {
  assert.deepEqual(sampleFromSchema({ type: 'object', properties: { city: { type: 'string' }, n: { type: 'integer' }, unit: { enum: ['c', 'f'] } }, required: ['city', 'unit'] }), { city: 'sample', unit: 'c' });
  const tools = [{ name: 'f', schema: { type: 'object', properties: { a: { type: 'string' } } } }];
  assert.equal(planAnswer('normal', desc({ tools })).tool.name, 'f');
  assert.equal(planAnswer('normal', desc({ tools, toolTurn: true })).tool, null);
});

test('breakToolCallBody breaks tool calls and leaves other answers alone', () => {
  const o = renderAnswer('openai', planAnswer('normal', desc({ tools: [{ name: 'f', schema: { type: 'object', properties: { city: { type: 'string' } } } }] })), desc(), false);
  const broken = JSON.parse(breakToolCallBody('openai', o.body));
  assert.throws(() => JSON.parse(broken.choices[0].message.tool_calls[0].function.arguments));
  const g = JSON.stringify({ candidates: [{ index: 0, content: { parts: [{ functionCall: { name: 'f', args: {} } }] } }] });
  assert.equal(JSON.parse(breakToolCallBody('gemini', g)).candidates[0].finishReason, 'MALFORMED_FUNCTION_CALL');
  assert.equal(breakToolCallBody('openai', JSON.stringify({ choices: [{ message: { content: 'hi' } }] })), null);
  assert.equal(breakToolCallBody('openai', 'not json'), null);
});
