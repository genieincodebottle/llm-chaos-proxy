# Security

## Reporting a problem

Please report security issues privately through [GitHub security advisories](https://github.com/genieincodebottle/llm-chaos-proxy/security/advisories/new), not in a public issue. You will get a reply within a few days.

## How the proxy handles your data

- It listens on `127.0.0.1` unless you pass `--host`. Do not expose it to a network you do not control: anyone who can reach it can use it as a relay to the providers and change its fault rules through `/__chaos/rules`.
- API keys and auth headers are passed to the provider unchanged. They are never written to logs, reports or disk.
- Logs and reports record the request path without its query string, because Gemini API keys can appear there.
- Request and response bodies are kept in memory only while a request is in flight. The report stores metadata (provider, model, status, timing, fault), not prompts or answers. Prompts are reduced to a short hash, used only to recognise retries and fallbacks.
- In `--mock` mode nothing is sent anywhere.
