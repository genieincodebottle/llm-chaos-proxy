# Usage guide

The full reference. For a first run, the [README](../README.md) is enough.

- [Two ways to run it](#two-ways-to-run-it)
- [Connect any app](#connect-any-app)
- [Faults](#faults)
- [Choose which requests fail](#choose-which-requests-fail)
- [The report](#the-report)
- [Use in CI](#use-in-ci)
- [Use as a library](#use-as-a-library)
- [Mock mode](#mock-mode)
- [What the official SDKs do with each fault](#what-the-official-sdks-do-with-each-fault)
- [All options](#all-options)
- [Limits](#limits)
- [Troubleshooting](#troubleshooting)

## Two ways to run it

**Wrap a command** (best for tests and CI). The proxy starts, runs your command, prints the report and exits with a pass or fail code:

```bash
npx llm-chaos-proxy --mock --preset flaky -- npm test
```

**Keep it running** (best for clicking through your app by hand). It listens on `http://127.0.0.1:8787` until you press `Ctrl+C`, then prints the report:

```bash
npx llm-chaos-proxy --mock --preset flaky
```

In this mode, point your app at the proxy yourself (next section). Each request is logged as it happens.

**From the source code**, with nothing to install:

```bash
git clone https://github.com/genieincodebottle/llm-chaos-proxy.git
node llm-chaos-proxy/bin/llm-chaos-proxy.js --mock --preset flaky -- npm test
```

## Connect any app

When you wrap a command, the proxy sets these environment variables for it. The official OpenAI, Anthropic and Google Gen AI SDKs read them, in Node.js and in Python:

| Provider | Environment variable | Value |
|---|---|---|
| OpenAI and OpenAI-compatible | `OPENAI_BASE_URL` | `http://127.0.0.1:<port>/v1` |
| Anthropic | `ANTHROPIC_BASE_URL` | `http://127.0.0.1:<port>` |
| Google Gemini | `GOOGLE_GEMINI_BASE_URL` | `http://127.0.0.1:<port>` |

`LLM_CHAOS_PROXY_URL` holds the plain proxy address.

If your app sets its own base URL in code, or uses another client (LangChain, LlamaIndex, Go, Java, curl), set the base URL to the same value. When the proxy keeps running, the port is `8787`:

```js
new OpenAI({ baseURL: 'http://127.0.0.1:8787/v1' });
new Anthropic({ baseURL: 'http://127.0.0.1:8787' });
new GoogleGenAI({ apiKey, httpOptions: { baseUrl: 'http://127.0.0.1:8787' } });
```

**Without `--mock`**, requests go on to the real provider with your API key, unchanged. To send OpenAI-style requests to another provider or a gateway, use `--upstream`:

```bash
npx llm-chaos-proxy --upstream openai=https://api.groq.com/openai --preset flaky
```

## Faults

Every fault uses the provider's exact error and stream format, so your SDK reacts as it would in production.

| Fault | What your app receives | Parameters (default) |
|---|---|---|
| `rate_limit` | 429 with a `retry-after` header | `retryAfter` (2) |
| `overloaded` | Anthropic 529 `overloaded_error`; OpenAI and Gemini 503 | `retryAfter` (2) |
| `server_error` | 500 | |
| `timeout` | No answer at all. Your app's timeout must fire | `closeAfterMs` (0 = never; otherwise drop the connection) |
| `slow_first_token` | A normal answer after a long wait | `delayMs` (8000) |
| `stream_cut` | 200 OK, some tokens, then the stream just ends with no end marker. A non-streamed request gets half a JSON body | `afterEvents` (3), `mode` (`end` or `reset`) |
| `stream_stall` | 200 OK, some tokens, then silence on an open connection. Streams only | `afterEvents` (3), `resumeAfterMs` (0 = never) |
| `stream_error` | 200 OK, some tokens, then the provider's mid-stream error. Streams only | `afterEvents` (3) |
| `malformed_tool_call` | A tool call your code cannot use: OpenAI arguments cut to invalid JSON; Anthropic streamed input cut, non-streamed input empty; Gemini `MALFORMED_FUNCTION_CALL` | |
| `refusal` | The model declines: OpenAI `refusal`, Anthropic `stop_reason: refusal`, Gemini `finishReason: SAFETY` | |
| `empty_response` | 200 OK with no text | |
| `max_tokens` | A short answer cut off by the token limit | |

`refusal`, `empty_response` and `max_tokens` are made by the proxy and never reach the real API, so they cost nothing. `malformed_tool_call` needs an answer with a tool call; otherwise the request passes through and the report counts it as "not applicable".

## Choose which requests fail

### Presets

| Preset | What it does |
|---|---|
| `flaky` | 429 on 15% of requests, 500 on 5%, a 4 s wait on 10%, a cut stream on 10% of streams |
| `outage` | Every request is overloaded |
| `rate-limited` | 429 on half of all requests, with `retry-after: 3` |
| `bad-streams` | Cut stream 30%, mid-stream error 20%, stall 10% (resumes after 30 s) |
| `bad-output` | Broken tool call 30%, refusal 10%, empty answer 10%, token-limit cut 10% |

### Your own rules: `--fault`

Format: `name[,key=value...]`. Add as many as you like; the first one that matches a request wins.

```bash
--fault rate_limit                          # every request
--fault rate_limit,p=0.3                    # 30% of requests
--fault overloaded,provider=openai          # only OpenAI fails
--fault stream_cut,afterEvents=10,mode=reset
--fault server_error,after=2,times=1        # only the 3rd request
--fault malformed_tool_call,nth=2           # every 2nd request
```

| Key | Meaning |
|---|---|
| `p` | Chance from 0 to 1 (default 1) |
| `provider` | `openai`, `openai-responses`, `anthropic` or `gemini` |
| `model` | Only models whose name contains this text |
| `path` | Only paths that contain this text |
| `stream` | `true` for streaming requests only, `false` for the rest |
| `nth` | Every nth matching request |
| `after` | Skip the first N matching requests |
| `times` | Fire at most N times |

Any other key is a fault parameter from the table above. Add `--seed 7` (any number) to get the same faults on every run.

### One request at a time: the `x-chaos-fault` header

Send the header with the same format, or `none`. This is the easiest way to write exact tests. The proxy removes it before forwarding.

```js
new OpenAI({ baseURL, defaultHeaders: { 'x-chaos-fault': 'stream_cut,afterEvents=5' } });
```

### A config file: `--config chaos.json`

```json
{
  "seed": 7,
  "preset": ["flaky"],
  "rules": [{ "fault": "overloaded", "probability": 1, "match": { "provider": "openai" }, "times": 3 }],
  "upstreams": { "openai": "https://api.groq.com/openai" },
  "failOn": "high"
}
```

### While it runs: the control API

| Request | Does |
|---|---|
| `GET /__chaos/report` | The report as JSON |
| `GET /__chaos/rules` | Current rules, with how often each matched and fired |
| `POST /__chaos/rules` | Replace the rules. Body: `[...rules]` or `{ "preset": "outage" }` |
| `POST /__chaos/reset` | Clear the report and the counters |

## The report

The proxy watches what your app does after each fault.

| Finding | Severity | Meaning |
|---|---|---|
| `truncated_answer_accepted` | high | A stream ended early with 200 OK and the app did not retry or fall back. It almost certainly used half an answer |
| `no_client_timeout` | high | A hung request was never abandoned. Users would see an endless spinner |
| `retry_storm` | high | The same request was sent 5 or more times within a minute |
| `retry_after_ignored` | warn | The app retried before the `retry-after` time the provider asked for |
| `no_backoff` | warn | The app retried a failure within 100 ms |
| `no_recovery` | info | An error with no retry or fallback. Fine if your app shows an error; check that it does |
| `check_bad_output` | info | A refusal, empty answer, cut answer or broken tool call, and no new request. Check what your app did with it |
| `recovered_by_retry`, `fallback_observed`, `client_timeout`, `handled_bad_output` | ok | Your app handled it |

A **retry** is the same request again, or the same last user message to the same provider. A **fallback** is the same last user message sent to a different provider within 15 seconds.

`--report-json report.json` saves the full report, including every request.

## Use in CI

```yaml
- run: npx llm-chaos-proxy --mock --preset flaky --seed 7 --run-timeout 300 -- npm test
```

| Exit code | Meaning |
|---|---|
| 0 | `Result: PASS` |
| 3 | Your command passed, but a finding reached `--fail-on` (default `high`) |
| 124 | Your command was still running after `--run-timeout` seconds |
| other | Your command's own exit code |

Use `--fail-on warn` to be stricter, or `--fail-on never` to only report. Keep `--seed` so a failure repeats the same way.

## Use as a library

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

`createChaosProxy` options: `port`, `host`, `mock`, `mockDelayMs`, `seed`, `preset`, `rules`, `upstreams`, `quiet`, `log`. TypeScript types are included.

## Mock mode

`--mock` answers OpenAI Chat Completions, Anthropic Messages and Gemini `generateContent`, streamed or not, in each provider's format. If the request offers tools, the mock calls the first tool with arguments built from its schema. If the last message is a tool result, it answers in text. That is enough to run a simple agent loop with no API key.

## What the official SDKs do with each fault

Measured with this tool using `openai` 7.71, `@anthropic-ai/sdk` 1.17 and `@google/genai` 3.7 for Node.js.

| Fault | OpenAI | Anthropic | Gemini |
|---|---|---|---|
| `stream_cut`, iterating the stream | **Half the answer, no error** | **Partial text, no error** | **Half the answer, no error** |
| `stream_cut`, `messages.stream().finalMessage()` | | Throws. Safe | |
| `malformed_tool_call` | `arguments: '{"city":'` (invalid JSON) | `input: {}` (the tool runs with missing arguments) | `finishReason: MALFORMED_FUNCTION_CALL` |
| `rate_limit`, `overloaded` | Retries, honours `retry-after` | Retries, honours `retry-after` | No retry by default |
| `stream_error` | Throws `APIError` | Throws `APIError` | Throws `ApiError` |

The bold cells are why this tool exists: the app gets 200 OK, no exception, and half an answer.

## All options

Run `npx llm-chaos-proxy --help` for the same list.

| Option | Does |
|---|---|
| `-- <command>` | Run the command through the proxy, then report and exit |
| `--mock` | Answer locally. No API key, no cost |
| `--preset <name>` | Add a preset (repeatable) |
| `--fault <spec>` | Add a rule (repeatable) |
| `--seed <n>` | Same faults on every run |
| `--config <file>` | Read options from a JSON file |
| `--upstream <provider>=<url>` | Send a provider somewhere else. `default=<url>` catches unknown paths |
| `--fail-on <level>` | `high` (default), `warn`, `info` or `never` |
| `--run-timeout <s>` | Stop the command after this many seconds (exit 124) |
| `--report-json <file>` | Save the report as JSON |
| `--port <n>`, `--host <addr>` | Where to listen (default `127.0.0.1:8787`; a free port when wrapping a command) |
| `--mock-delay <ms>` | Delay between mock stream events (default 30) |
| `--verbose`, `--quiet` | Show or hide one log line per request |
| `--list-faults`, `--list-presets` | Show the faults or presets |

## Limits

- The OpenAI Responses API (`/v1/responses`) gets the network and stream faults. Mock mode and the answer faults (`malformed_tool_call`, `refusal`, `empty_response`, `max_tokens`) cover Chat Completions, Anthropic Messages and Gemini.
- Retries and fallbacks are only seen if they go through the proxy.
- It is built for development and CI, not production traffic.

## Troubleshooting

| You see | Fix |
|---|---|
| Your app still calls the real API | It sets its own base URL or does not use an official SDK. Set the base URL as in [Connect any app](#connect-any-app) |
| `no upstream for <path>` (502) | The proxy does not recognise the path. Use `--mock`, or `--upstream default=<url>` |
| A fault shows as "not applicable" | It does not fit that request, for example `stream_error` on a non-streamed request, or `malformed_tool_call` on an answer with no tool call |
| `Result: FAIL, your command hung (exit 124)` | A request never ended and your app never gave up. Add a request timeout, and an idle timeout between stream events |
| Port 8787 is in use | Use `--port 0` for any free port, or pick another |
