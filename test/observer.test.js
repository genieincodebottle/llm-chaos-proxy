import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createObserver, formatReport } from '../src/observer.js';

// A fake clock so timing-based findings are exact.
function setup() {
  let t = 1_000_000;
  const obs = createObserver({ now: () => t, recoveryWindowMs: 15000, stormAttempts: 5, hangLimitMs: 30000 });
  const req = (o) => {
    const rec = obs.begin({ provider: 'openai', model: 'm', stream: false, path: '/v1/chat/completions', fingerprint: 'fp1', promptKey: 'pk1', ...o });
    return rec;
  };
  return { obs, req, tick: (ms) => (t += ms) };
}
const ids = (rep) => rep.findings.map((f) => `${f.severity}:${f.id}`);

test('retry that ignores retry-after is flagged', () => {
  const { obs, req, tick } = setup();
  const a = req({ fault: 'rate_limit', params: { retryAfter: 5 } });
  obs.end(a, { status: 429, outcome: 'complete' });
  tick(500);
  obs.end(req({}), { status: 200, outcome: 'complete' });
  assert.deepEqual(ids(obs.report(true)), ['warn:retry_after_ignored']);
});

test('retry that waits is recovery; instant retry after 500 is no backoff', () => {
  const { obs, req, tick } = setup();
  const a = req({ fault: 'rate_limit', params: { retryAfter: 1 } });
  obs.end(a, { status: 429, outcome: 'complete' });
  tick(1100);
  obs.end(req({}), { status: 200, outcome: 'complete' });
  const b = req({ fingerprint: 'fp2', promptKey: 'pk2', fault: 'server_error', params: {} });
  obs.end(b, { status: 500, outcome: 'complete' });
  tick(10);
  obs.end(req({ fingerprint: 'fp2', promptKey: 'pk2' }), { status: 200, outcome: 'complete' });
  assert.deepEqual(ids(obs.report(true)).sort(), ['ok:recovered_by_retry', 'warn:no_backoff']);
});

test('fallback needs the same prompt on another provider', () => {
  const { obs, req, tick } = setup();
  const a = req({ fault: 'overloaded', params: { retryAfter: 2 } });
  obs.end(a, { status: 503, outcome: 'complete' });
  tick(100);
  obs.end(req({ provider: 'anthropic', fingerprint: 'other', promptKey: 'unrelated' }), { status: 200, outcome: 'complete' });
  assert.deepEqual(ids(obs.report(true)), ['info:no_recovery']);
  obs.end(req({ provider: 'anthropic', fingerprint: 'fb', promptKey: 'pk1' }), { status: 200, outcome: 'complete' });
  assert.deepEqual(ids(obs.report(true)), ['ok:fallback_observed']);
});

test('a clean stream cut with no reaction is high severity, only once settled', () => {
  const { obs, req, tick } = setup();
  const a = req({ stream: true, fault: 'stream_cut', params: { afterEvents: 3, mode: 'end' } });
  obs.end(a, { status: 200, outcome: 'complete' });
  assert.deepEqual(ids(obs.report(false)), []); // still inside the recovery window
  tick(16000);
  assert.deepEqual(ids(obs.report(false)), ['high:truncated_answer_accepted']);
});

test('retry storm', () => {
  const { obs, req, tick } = setup();
  for (let i = 0; i < 6; i++) {
    obs.end(req({ fault: 'server_error', params: {} }), { status: 500, outcome: 'complete' });
    tick(300);
  }
  assert.ok(ids(obs.report(true)).includes('high:retry_storm'));
});

test('hangs: client timeout is ok, no timeout is high', () => {
  const { obs, req, tick } = setup();
  const a = req({ fault: 'timeout', params: { closeAfterMs: 0 } });
  tick(2000);
  obs.end(a, { outcome: 'client_aborted' });
  assert.deepEqual(ids(obs.report(true)), ['ok:client_timeout']);

  const s = setup();
  s.req({ stream: true, fault: 'stream_stall', params: { afterEvents: 3, resumeAfterMs: 0 } });
  s.tick(31000);
  assert.deepEqual(ids(s.obs.report(false)), ['high:no_client_timeout']);

  // markHanging: the client is being stopped by force, so its abort is not a timeout.
  const h = setup();
  const r = h.req({ fault: 'timeout', params: { closeAfterMs: 0 } });
  h.tick(1000);
  h.obs.markHanging();
  h.obs.end(r, { outcome: 'client_aborted' });
  assert.deepEqual(ids(h.obs.report(true)), ['high:no_client_timeout']);
});

test('bad output with no follow-up asks you to check the app', () => {
  const { obs, req } = setup();
  obs.end(req({ fault: 'malformed_tool_call', params: {} }), { status: 200, outcome: 'complete' });
  obs.end(req({ fingerprint: 'x', promptKey: null, fault: 'refusal', params: {} }), { status: 200, outcome: 'complete', applied: false });
  const rep = obs.report(true);
  assert.deepEqual(ids(rep), ['info:check_bad_output']);
  assert.equal(rep.faults.refusal.notApplicable, 1);
  assert.match(formatReport(rep), /\[INFO\] Got a tool call with broken arguments/);
  assert.match(formatReport(rep), /malformed_tool_call x1, refusal not applicable x1/);
});

test('identical findings are printed once, with a count; colour is opt-in', () => {
  const { obs, req, tick } = setup();
  for (const fp of ['a', 'b']) {
    obs.end(req({ fingerprint: fp, promptKey: fp, stream: true, fault: 'stream_cut', params: { afterEvents: 3, mode: 'end' } }), { status: 200, outcome: 'complete' });
  }
  tick(1);
  const text = formatReport(obs.report(true));
  assert.equal(text.match(/\[HIGH\]/g).length, 1);
  assert.match(text, /\(x2: requests #1, #2\)/);
  assert.doesNotMatch(text, /\x1b\[/);
  assert.match(formatReport(obs.report(true), { color: true }), /\x1b\[1;31m\[HIGH\]/);
});
