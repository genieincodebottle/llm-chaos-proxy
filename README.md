# LLM Chaos Proxy

[![npm](https://img.shields.io/npm/v/llm-chaos-proxy?color=blue)](https://www.npmjs.com/package/llm-chaos-proxy)
[![test](https://github.com/genieincodebottle/llm-chaos-proxy/actions/workflows/test.yml/badge.svg)](https://github.com/genieincodebottle/llm-chaos-proxy/actions/workflows/test.yml)
[![License](https://img.shields.io/badge/License-MIT-green)](LICENSE)

LLM APIs fail in production: rate limits, timeouts, and streams that stop halfway while still returning **200 OK**. Most apps are never tested against these.

**This tool breaks your LLM calls on purpose, on your laptop or in CI, and tells you what your app did wrong.** Works with OpenAI, Anthropic (Claude) and Google Gemini. Free, open source, no dependencies.

![Running a chat app through llm-chaos-proxy: a cut stream is saved as half an answer and the run fails; the fixed app retries, falls back and passes](https://raw.githubusercontent.com/genieincodebottle/llm-chaos-proxy/main/assets/demo.gif)

## Quick start

**1. Install Node.js 22 or later.**

| Your system | Command |
|---|---|
| Windows | `winget install OpenJS.NodeJS.LTS` |
| macOS | `brew install node` |
| Linux | Follow [nodejs.org/download](https://nodejs.org/en/download) |

**2. Run your app through the proxy.** Put your usual start command after `--`:

```bash
npx llm-chaos-proxy --mock --preset bad-streams -- node your-app.js
```

- `--mock` answers with a fake model, so you need no API key and it costs nothing.
- `--preset bad-streams` picks what to break. See [other presets](#common-commands).
- Your app is pointed at the proxy for you. This works for apps that use the official OpenAI, Anthropic or Gemini SDKs. For anything else, see [connect any app](docs/USAGE.md#connect-any-app).

**3. Read the result.** It ends with `Result: PASS` or `Result: FAIL`, and each problem comes with a one-line fix.

**Want to see it first?** Run the two apps from the GIF:

```bash
git clone https://github.com/genieincodebottle/llm-chaos-proxy.git
cd llm-chaos-proxy/examples
npm install
npm run before    # a typical chat app: FAIL
npm run after     # the same app, fixed: PASS
```

## Common commands

| To test | Run |
|---|---|
| Streams that stop or stall halfway | `npx llm-chaos-proxy --mock --preset bad-streams -- <your command>` |
| A normal bad day (429s, 500s, slow answers) | `npx llm-chaos-proxy --mock --preset flaky -- <your command>` |
| Broken tool calls, refusals, empty answers | `npx llm-chaos-proxy --mock --preset bad-output -- <your command>` |
| OpenAI is down: does your fallback work? | `npx llm-chaos-proxy --mock --fault overloaded,provider=openai -- <your command>` |
| The same, against the real API | Leave out `--mock`. Your API key passes through unchanged |

Run `npx llm-chaos-proxy --list-faults` to see all 12 faults. Options, rules and the full report are in the **[usage guide](docs/USAGE.md)**.

## Use in CI

```yaml
- run: npx llm-chaos-proxy --mock --preset flaky --run-timeout 300 -- npm test
```

The step fails when your app mishandles a fault, or hangs.

## Safety

- **Local only.** It listens on `127.0.0.1`, and in `--mock` mode nothing leaves your machine.
- **Your keys stay yours.** API keys pass straight through to the provider and are never logged or saved.
- **For testing only.** Do not put it in front of production traffic.

## If something goes wrong

| You see | Fix |
|---|---|
| Your app still calls the real API | It is not using an official SDK, or it sets its own base URL. See [connect any app](docs/USAGE.md#connect-any-app) |
| `Result: FAIL, your command hung (exit 124)` | Your app never gave up on a request that hangs. Add a request timeout |
| `npx` asks `Ok to proceed? (y)` | Type `y`. It downloads the tool the first time |

More in [troubleshooting](docs/USAGE.md#troubleshooting).

## More

[Usage guide](docs/USAGE.md) · [Changelog](CHANGELOG.md) · [Security](SECURITY.md)

[MIT](LICENSE) licensed. Created and maintained by Rajesh Srivastava ([@genieincodebottle](https://github.com/genieincodebottle)). Contributions welcome.
