import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from '../src/cli.js';

const BIN = fileURLToPath(new URL('../bin/llm-chaos-proxy.js', import.meta.url));
const run = (args, opts = {}) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', timeout: 30000, ...opts });

test('parseArgs', () => {
  const a = parseArgs(['--mock', '--fault', 'rate_limit,p=0.5', '--preset', 'flaky', '--upstream', 'openai=https://x.test/openai', '--seed', '3', '--', 'node', 'app.js']);
  assert.equal(a.mock, true);
  assert.equal(a.rules[0].probability, 0.5);
  assert.deepEqual(a.presets, ['flaky']);
  assert.equal(a.upstreams.openai, 'https://x.test/openai');
  assert.deepEqual(a.command, ['node', 'app.js']);
  assert.throws(() => parseArgs(['--port', 'abc']), /whole number/);
  assert.throws(() => parseArgs(['--preset', 'nope']), /unknown preset/);
  assert.throws(() => parseArgs(['--wat']), /unknown option/);
});

test('--help, --version, --list-faults', () => {
  assert.match(run(['--help']).stdout, /Usage/);
  assert.match(run(['--version']).stdout, /^\d+\.\d+\.\d+/);
  assert.match(run(['--list-faults']).stdout, /malformed_tool_call/);
  assert.equal(run(['--fault', 'nope']).status, 1);
});

// A tiny client that streams once and trusts whatever arrives: the classic bug.
const NAIVE_CLIENT = `
const r = await fetch(process.env.OPENAI_BASE_URL + '/chat/completions', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'm', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
});
const text = await r.text();
console.log('client got', text.length, 'bytes');
`;

test('run mode fails a client that accepts a truncated stream, and passes one that is not hit', () => {
  const bad = run(['--mock', '--quiet', '--fault', 'stream_cut', '--', process.execPath, '--input-type=module', '-e', NAIVE_CLIENT]);
  assert.equal(bad.status, 3, bad.stderr);
  assert.match(bad.stderr, /HIGH\] A stream ended early/);
  assert.match(bad.stderr, /Result: FAIL, 1 finding to fix \(exit 3\)/);
  assert.doesNotMatch(bad.stderr, /\x1b\[/); // no colour codes when output is not a terminal

  const good = run(['--mock', '--quiet', '--', process.execPath, '--input-type=module', '-e', NAIVE_CLIENT]);
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stderr, /Findings: none/);
  assert.match(good.stderr, /Result: PASS/);
});

test('run mode stops a client that hangs and reports it', () => {
  const r = run(['--mock', '--quiet', '--run-timeout', '2', '--fault', 'timeout', '--', process.execPath, '--input-type=module', '-e', NAIVE_CLIENT]);
  assert.equal(r.status, 124, r.stderr);
  assert.match(r.stderr, /HIGH\] Client still waiting/);
  assert.match(r.stderr, /Result: FAIL, your command hung/);
});
