# llm-chaos-proxy

[![npm](https://img.shields.io/npm/v/llm-chaos-proxy?color=blue)](https://www.npmjs.com/package/llm-chaos-proxy)
[![test](https://github.com/genieincodebottle/llm-chaos-proxy/actions/workflows/test.yml/badge.svg)](https://github.com/genieincodebottle/llm-chaos-proxy/actions/workflows/test.yml)
[![License](https://img.shields.io/badge/License-MIT-green)](LICENSE)

**Chaos testing for LLM apps.** A local proxy that sits between your app and the OpenAI, Anthropic or Gemini API and breaks responses on purpose: 429s, overloads, hangs, streams that stop halfway, broken tool calls, refusals. Every failure is in the provider's exact wire format, so your SDK reacts as it would in production. Then it tells you how your app coped.

Zero dependencies. CLI and library. Works with any language, because it is just an HTTP base URL.

## Why

Your app is tested against a healthy API. Production is not healthy. The worst failures do not even look like failures: they return **HTTP 200**.

Here is what the official SDKs do when a stream is cut partway, with no error, the way a dropped upstream connection often looks. Measured with this tool:

| SDK (version tested) | Stream cut cleanly after a few tokens |
|---|---|
| `openai` (Node, 7.71) iterating the stream | **Resolves normally with half the answer.** No error. |
| `@google/genai` (3.7) `generateContentStream` | **Resolves normally with half the answer.** No error. |
| `@anthropic-ai/sdk` (1.17) iterating `messages.create({stream: true})` | **Resolves normally with partial (here empty) text.** No error. |
| `@anthropic-ai/sdk` (1.17) `messages.stream().finalMessage()` | Throws `stream ended without producing a Message`. Safe. |

And a tool call whose arguments get cut off:

| SDK | What your code receives |
|---|---|
| `openai` `chat.completions.stream().finalChatCompletion()` | `arguments: '{"city":'` (invalid JSON your code must catch) |
| `@anthropic-ai/sdk` `messages.stream().finalMessage()` | `input: {}` (the SDK's lenient parser drops the half value, so your tool runs **with missing arguments**) |
| `@google/genai` | `finishReason: MALFORMED_FUNCTION_CALL`, no function call |

Two more facts from the same run: the OpenAI and Anthropic SDKs retry 429 and overloaded errors and honour `retry-after`; the Gemini SDK does not retry a 429 by default.

If your app saves, shows or acts on what it received, these become silent data bugs. `llm-chaos-proxy` makes them happen on your laptop and in CI, on purpose, before your users find them.

## Quick start (one minute, no API key)

You need Node.js 22 or later.

```bash
npx llm-chaos-proxy --mock --preset bad-streams
```

The proxy listens on `http://127.0.0.1:8787`. `--mock` answers locally, so nothing is sent to a real API and no key is needed. Point your app at it:

| Client | Setting |
|---|---|
| OpenAI SDK (Node, Python) and OpenAI-compatible clients | base URL `http://127.0.0.1:8787/v1`, or env `OPENAI_BASE_URL` |
| Anthropic SDK (Node, Python) | base URL `http://127.0.0.1:8787`, or env `ANTHROPIC_BASE_URL` |
| Google Gen AI SDK (Node) | `httpOptions: { baseUrl: 'http://127.0.0.1:8787' }`, or env `GOOGLE_GEMINI_BASE_URL` |
| Anything else (LangChain, LlamaIndex, curl, Go, Java) | the same base URLs; the proxy recognises the request path |

Use your app as normal. Each request is logged as it happens. Press `Ctrl+C` for the report.

## Run it in CI

Put `--` and your test command after the options. The proxy starts on a free port, sets `OPENAI_BASE_URL`, `ANTHROPIC_BASE_URL` and `GOOGLE_GEMINI_BASE_URL` for the command, runs it, prints the report and sets the exit code.

```bash
npx llm-chaos-proxy --mock --preset bad-streams --seed 7 --run-timeout 300 -- npm test
```

Real output, from [`examples/naive-chat.mjs`](examples/naive-chat.mjs), a typical streaming loop:

```text
#1 openai gpt-4.1-mini stream  stream_cut  200  146ms
saved: "This is "
#2 openai gpt-4.1-mini stream  stream_cut  200  143ms
saved: "This is "
#3 openai gpt-4.1-mini stream  pass  200  712ms
saved: "This is a mock answer from llm-chaos-proxy. ..."

llm-chaos-proxy report
======================
Requests: 5 (openai 5) over 2.9s
Faults injected:
  stream_cut           2

Findings: 2 high, 0 warn, 0 info, 0 ok
  [HIGH] A stream ended early with status 200 and the client did not react
         Request #1 (openai) got 3 events and then the stream closed cleanly, without its end
         marker. The client neither retried nor fell back, so your app probably showed or stored a
         partial answer as if it were complete. Check for the end marker (OpenAI [DONE] or
         finish_reason, Anthropic message_stop, Gemini finishReason) before trusting a streamed
         answer.
Failing: findings at or above "high" (exit 3).
```

The same questions through [`examples/resilient-chat.mjs`](examples/resilient-chat.mjs), which checks `finish_reason`, uses an idle timeout, retries once and then falls back to Anthropic:

```text
#1 openai gpt-4.1-mini stream  stream_cut  200  142ms
  openai failed: stream ended without finish_reason (truncated)
#2 openai gpt-4.1-mini stream  stream_cut  200  142ms
  openai failed: stream ended without finish_reason (truncated)
#3 anthropic claude-haiku-4-5 stream  pass  200  810ms
saved: "This is a mock answer from llm-chaos-proxy. ..."

Findings: 0 high, 0 warn, 0 info, 3 ok
  [ OK ] Retried after a cut stream
  [ OK ] Fell back from openai to anthropic after a cut response
  [ OK ] Retried after a cut stream
```

| Exit code | Meaning |
|---|---|
| 0 | Command passed and no finding reached `--fail-on` (default `high`) |
| 3 | Command passed, but findings reached `--fail-on` |
| 124 | Command was still running after `--run-timeout` seconds (a hang) |
| other | The command's own exit code |

Use `--seed` so a failing run fails the same way next time.

## Against the real API

Leave out `--mock` and the proxy forwards to the real provider with your API key, which passes through untouched. Faults are applied to the real responses: a real stream is cut after real tokens, a real tool call gets broken arguments.

```bash
npx llm-chaos-proxy --fault rate_limit,p=0.2 --fault stream_cut,p=0.1,provider=anthropic
```

Use `--upstream` for OpenAI-compatible providers or gateways:

```bash
npx llm-chaos-proxy --upstream openai=https://api.groq.com/openai --preset flaky
```

## Faults

| Fault | What your app receives | Parameters (default) |
|---|---|---|
| `rate_limit` | 429 in the provider's format, with `retry-after` | `retryAfter` (2) |
| `overloaded` | Anthropic 529 `overloaded_error`; OpenAI and Gemini 503 | `retryAfter` (2) |
| `server_error` | 500 in the provider's format | |
| `timeout` | Nothing, ever. Your client timeout must fire | `closeAfterMs` (0 = never; otherwise drop the connection) |
| `slow_first_token` | A normal answer, after a long wait | `delayMs` (8000) |
| `stream_cut` | Status 200, some tokens, then the stream just ends with no end marker. A non-stream request gets half a JSON body | `afterEvents` (3), `mode` (`end` or `reset`) |
| `stream_stall` | Status 200, some tokens, then silence on an open connection (streams only) | `afterEvents` (3), `resumeAfterMs` (0 = never) |
| `stream_error` | Status 200, some tokens, then the provider's mid-stream error event (streams only) | `afterEvents` (3) |
| `malformed_tool_call` | A tool call your code cannot use: OpenAI arguments cut to invalid JSON; Anthropic streamed input cut, non-streamed input empty; Gemini `MALFORMED_FUNCTION_CALL` | |
| `refusal` | The model declines: OpenAI `refusal`, Anthropic `stop_reason: refusal`, Gemini `finishReason: SAFETY` | |
| `empty_response` | Status 200 with no text | |
| `max_tokens` | A short answer cut by the token limit: `length`, `max_tokens`, `MAX_TOKENS` | |

`refusal`, `empty_response` and `max_tokens` are built by the proxy and never reach the real API, so they cost nothing. `malformed_tool_call` needs an answer with a tool call; when there is none, the request passes through and the report counts it as "not applicable".

Run `npx llm-chaos-proxy --list-faults` for the same list in your terminal.

## Choosing which requests fail

**`--fault`** adds a rule. Format: `name[,key=value...]`.

```bash
--fault rate_limit                          # every request
--fault rate_limit,p=0.3                    # 30% of requests
--fault overloaded,provider=openai          # only OpenAI is down: does your fallback work?
--fault stream_cut,stream=true,afterEvents=10,mode=reset
--fault server_error,after=2,times=1        # only the 3rd request
--fault malformed_tool_call,nth=2           # every 2nd request
```

Rule keys: `p` (probability), `provider` (`openai`, `openai-responses`, `anthropic`, `gemini`), `model` (substring), `path` (substring), `stream`, `nth`, `after`, `times`. Every other key is a fault parameter. Rules are checked in order and the first one that fires wins.

**`--preset`** adds a ready-made set:

| Preset | Rules |
|---|---|
| `flaky` | rate_limit 15%, server_error 5%, slow_first_token 10% (4s), stream_cut 10% of streams |
| `outage` | overloaded on every request |
| `rate-limited` | rate_limit 50% with `retry-after: 3` |
| `bad-streams` | stream_cut 30%, stream_error 20%, stream_stall 10% (resumes after 30s) |
| `bad-output` | malformed_tool_call 30%, refusal 10%, empty_response 10%, max_tokens 10% |

**Per request**, send the header `x-chaos-fault` with the same format, or `none`. This is the easiest way to write exact tests. The proxy removes every `x-chaos-*` header before forwarding.

```js
const client = new OpenAI({ baseURL: proxyUrl + '/v1', defaultHeaders: { 'x-chaos-fault': 'stream_cut,afterEvents=5' } });
```

**A config file** holds everything in one place: `--config chaos.json`.

```json
{
  "seed": 7,
  "preset": ["flaky"],
  "rules": [{ "fault": "overloaded", "probability": 1, "match": { "provider": "openai" }, "times": 3 }],
  "upstreams": { "openai": "https://api.groq.com/openai" },
  "failOn": "high"
}
```

**At runtime**, change rules without restarting: `POST /__chaos/rules` with `[...rules]` or `{ "preset": "outage" }`. `GET /__chaos/report` returns the report as JSON, `POST /__chaos/reset` clears it.

## The report

The proxy watches what your client does after each fault and reports it.

| Finding | Severity | Meaning |
|---|---|---|
| `truncated_answer_accepted` | high | A stream ended early with status 200 and the client neither retried nor fell back. It almost certainly used half an answer |
| `no_client_timeout` | high | A hung request was never abandoned. Users would see an endless spinner |
| `retry_storm` | high | The same request was sent 5 or more times within a minute |
| `retry_after_ignored` | warn | The client retried before the `retry-after` the provider asked for |
| `no_backoff` | warn | The client retried a failure within 100ms |
| `no_recovery` | info | An error with no retry or fallback. Fine if your app shows an error; check it does |
| `check_bad_output` | info | A refusal, empty answer, cut answer or broken tool call with no follow-up request. Check what your app did with it |
| `recovered_by_retry`, `fallback_observed`, `client_timeout`, `handled_bad_output` | ok | Your app handled it |

A retry is the same request body again, or the same final user message to the same provider. A fallback is the same final user message sent to a different provider within 15 seconds. `--report-json report.json` writes the full report with every request.

## As a library

```js
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import OpenAI from 'openai';
import { createChaosProxy } from 'llm-chaos-proxy';
import { answerQuestion } from '../src/chat.js'; // your code, which takes a client

let proxy;
before(async () => {
  proxy = await createChaosProxy({ mock: true, port: 0, quiet: true });
});
after(() => proxy.close());

test('a cut stream is never saved as a full answer', async () => {
  proxy.setRules([{ fault: 'stream_cut', times: 1 }]);
  const client = new OpenAI({ apiKey: 'test', baseURL: proxy.url + '/v1' });
  await answerQuestion(client, 'What is RAG?');
  const report = proxy.report(true);
  assert.equal(report.summary.high, 0, JSON.stringify(report.findings, null, 2));
});
```

Types are included. `createChaosProxy` options: `port`, `host`, `mock`, `mockDelayMs`, `seed`, `preset`, `rules`, `upstreams`, `quiet`, `log`.

## Mock mode

`--mock` answers OpenAI Chat Completions, Anthropic Messages and Gemini `generateContent`, streaming and not, in each provider's format. When the request offers tools, the mock calls the first tool with arguments built from its JSON schema; when the last message is a tool result, it answers in text. That is enough to run a simple agent loop with no API key and no cost.

## Safety

- Binds to `127.0.0.1` by default. It is a test tool; do not expose it.
- API keys pass through to the provider and are never stored or logged. Log lines and reports leave out query strings, where Gemini keys can appear.
- Nothing leaves your machine in `--mock` mode.

## Limits

- The OpenAI Responses API (`/v1/responses`) gets the transport faults (`rate_limit`, `overloaded`, `server_error`, `timeout`, `slow_first_token`, `stream_cut`, `stream_stall`, `stream_error`). The content faults and mock mode cover Chat Completions, Anthropic Messages and Gemini.
- Retry and fallback detection is based on what reaches the proxy. A fallback to a provider that does not go through the proxy is not seen.
- Not for production traffic. It is built for development and CI.

## License

MIT
