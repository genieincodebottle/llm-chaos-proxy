# Changelog

## [0.1.0] - 2026-12-08

First release.

- Proxy in front of the OpenAI (Chat Completions and Responses), Anthropic Messages and Gemini APIs, forwarding to the real API or answering in mock mode.
- 12 faults in each provider's wire format: `rate_limit`, `overloaded`, `server_error`, `timeout`, `slow_first_token`, `stream_cut`, `stream_stall`, `stream_error`, `malformed_tool_call`, `refusal`, `empty_response`, `max_tokens`.
- Rules with probability, provider, model, path and stream matching, `nth`, `after`, `times`, and a seed for repeatable runs. Five presets.
- Per-request `x-chaos-fault` header and a runtime control API (`/__chaos/*`).
- Report of how the client reacted: truncated answers accepted, missing timeouts, retry storms, ignored `retry-after`, no backoff, retries and fallbacks.
- Run mode (`-- <command>`) for CI, with `--fail-on` and `--run-timeout`.
- Library API with TypeScript types. No dependencies.
- Clear output: identical findings grouped, a final `Result: PASS` or `Result: FAIL` line, colour in terminals (`NO_COLOR` turns it off). Run mode is quiet by default (`--verbose` shows each request).
