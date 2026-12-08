// Command line interface.

import { readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createChaosProxy, VERSION } from './proxy.js';
import { FAULTS, PRESETS, parseFaultSpec } from './faults.js';
import { formatReport, SEVERITY_ORDER } from './observer.js';

const HELP = `llm-chaos-proxy ${VERSION}
Break your LLM calls on purpose: 429s, overloads, hangs, cut streams, broken
tool calls and refusals, in the exact OpenAI, Anthropic and Gemini formats.
Then see how your app coped.

Usage
  llm-chaos-proxy [options]                 run the proxy until Ctrl+C
  llm-chaos-proxy [options] -- <command>    run <command> through the proxy, then report

Point your client at the proxy:
  OpenAI     base URL  http://127.0.0.1:8787/v1      (env OPENAI_BASE_URL)
  Anthropic  base URL  http://127.0.0.1:8787         (env ANTHROPIC_BASE_URL)
  Gemini     base URL  http://127.0.0.1:8787         (httpOptions.baseUrl)

Options
  --fault <spec>         Add a fault rule (repeatable). Spec: name[,key=value...]
                         e.g.  rate_limit,p=0.3
                               stream_cut,provider=anthropic,afterEvents=5
                         Keys: p, provider, model, path, stream, nth, after, times,
                         plus the fault's own parameters (see --list-faults).
  --preset <name>        Add a preset set of rules (repeatable, see --list-presets)
  --mock                 Answer locally instead of calling the real API. No API key needed.
  --mock-delay <ms>      Delay between mock stream events (default 30)
  --upstream <p>=<url>   Send a provider somewhere else, e.g. openai=https://api.groq.com/openai
                         default=<url> catches paths the proxy does not recognise
  --config <file>        JSON config: { port, host, mock, seed, preset, rules, upstreams, failOn }
  --seed <n>             Make random faults repeatable
  --port <n>             Port (default 8787; 0 = any free port; run mode defaults to 0)
  --host <addr>          Bind address (default 127.0.0.1)
  --report-json <file>   Also write the report as JSON when done
  --fail-on <level>      Run mode: exit 3 if any finding is at least high|warn|info (default high), or never
  --run-timeout <s>      Run mode: stop the command after <s> seconds (exit 124), so a hang cannot stall CI
  --quiet                No per-request log lines (the default in run mode)
  --verbose              Per-request log lines, also in run mode
  --list-faults          Show every fault and its parameters
  --list-presets         Show the presets
  -h, --help             Show this help
  -v, --version          Show the version

Per request: send header  x-chaos-fault: <spec>  (or "none") to force a fault.
Control API: GET /__chaos/report, GET|POST /__chaos/rules, POST /__chaos/reset
`;

export async function main(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`llm-chaos-proxy: ${err.message}\nRun llm-chaos-proxy --help for usage.\n`);
    return 1;
  }
  if (args.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (args.version) {
    process.stdout.write(VERSION + '\n');
    return 0;
  }
  if (args.listFaults) {
    process.stdout.write(listFaults());
    return 0;
  }
  if (args.listPresets) {
    process.stdout.write(listPresets());
    return 0;
  }

  let config = {};
  if (args.config) {
    try {
      config = JSON.parse(readFileSync(args.config, 'utf8'));
    } catch (err) {
      process.stderr.write(`llm-chaos-proxy: cannot read config ${args.config}: ${err.message}\n`);
      return 1;
    }
  }
  const runMode = args.command.length > 0;
  const failOn = args.failOn ?? config.failOn ?? 'high';
  if (!['high', 'warn', 'info', 'never'].includes(failOn)) {
    process.stderr.write(`llm-chaos-proxy: --fail-on must be high, warn, info or never\n`);
    return 1;
  }

  let proxy;
  try {
    proxy = await createChaosProxy({
      port: args.port ?? config.port ?? (runMode ? 0 : 8787),
      host: args.host ?? config.host,
      mock: args.mock || Boolean(config.mock),
      mockDelayMs: args.mockDelay ?? config.mockDelayMs,
      seed: args.seed ?? config.seed,
      preset: [...[].concat(config.preset || []), ...args.presets],
      rules: [...(config.rules || []), ...args.rules],
      upstreams: { ...(config.upstreams || {}), ...args.upstreams },
      quiet: args.verbose ? false : args.quiet || runMode,
    });
  } catch (err) {
    process.stderr.write(`llm-chaos-proxy: ${err.message}\n`);
    return 1;
  }

  const color = Boolean(process.stderr.isTTY) && !process.env.NO_COLOR;
  const paint = (code, text) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
  const rules = proxy.getRules();
  const ruleText = rules.length
    ? rules.map((r) => `${r.fault}${r.probability < 1 ? ` ${Math.round(r.probability * 100)}%` : ''}${r.match.provider ? ` (${r.match.provider} only)` : ''}`).join(', ')
    : 'none yet (send an x-chaos-fault header, or use --fault / --preset)';
  process.stderr.write(`llm-chaos-proxy ${VERSION} on ${proxy.url} ${args.mock || config.mock ? '(mock: no real API calls)' : '(forwarding to the real APIs)'}\n`);
  process.stderr.write(`Faults: ${ruleText}\n`);

  const finish = (final) => {
    const rep = proxy.report(final);
    process.stderr.write(formatReport(rep, { color }));
    if (args.reportJson) {
      try {
        writeFileSync(args.reportJson, JSON.stringify(rep, null, 2));
        process.stderr.write(`Report written to ${args.reportJson}\n`);
      } catch (err) {
        process.stderr.write(`llm-chaos-proxy: cannot write ${args.reportJson}: ${err.message}\n`);
      }
    }
    return rep;
  };

  if (runMode) {
    process.stderr.write(`Running: ${args.command.join(' ')}\n\n`);
    const env = {
      ...process.env,
      LLM_CHAOS_PROXY_URL: proxy.url,
      OPENAI_BASE_URL: `${proxy.url}/v1`,
      ANTHROPIC_BASE_URL: proxy.url,
      GOOGLE_GEMINI_BASE_URL: proxy.url,
    };
    let timedOut = false;
    const code = await new Promise((resolve) => {
      // On Windows, npm, npx, pytest and friends are .cmd shims that need a shell;
      // a real .exe must not go through one, or paths with spaces break.
      const shell = process.platform === 'win32' && !/\.exe$/i.test(args.command[0]);
      const child = spawn(args.command[0], args.command.slice(1), { stdio: 'inherit', env, shell });
      const limit = args.runTimeout ?? config.runTimeout;
      const killer = limit
        ? setTimeout(() => {
            timedOut = true;
            process.stderr.write(`\nllm-chaos-proxy: command still running after ${limit}s, stopping it.\n`);
            // Mark open requests first: killing the child closes their sockets,
            // which would otherwise look like the client timing out on its own.
            proxy.markHanging();
            child.kill();
          }, limit * 1000)
        : null;
      child.on('error', (err) => {
        process.stderr.write(`llm-chaos-proxy: cannot run ${args.command[0]}: ${err.message}\n`);
        resolve(127);
      });
      child.on('exit', (c, signal) => {
        if (killer) clearTimeout(killer);
        resolve(c ?? (signal ? 1 : 0));
      });
    });
    const rep = finish(true);
    await proxy.close();
    if (timedOut) {
      process.stderr.write(paint('1;31', `Result: FAIL, your command hung (exit 124)`) + '\n');
      return 124;
    }
    if (code !== 0) {
      process.stderr.write(paint('1;31', `Result: FAIL, your command exited with ${code}`) + '\n');
      return code;
    }
    const failing = failOn === 'never' ? [] : rep.findings.filter((f) => SEVERITY_ORDER[f.severity] >= SEVERITY_ORDER[failOn]);
    if (failing.length) {
      process.stderr.write(paint('1;31', `Result: FAIL, ${failing.length} finding${failing.length > 1 ? 's' : ''} to fix (exit 3)`) + '\n');
      return 3;
    }
    process.stderr.write(paint('1;32', 'Result: PASS') + '\n');
    return 0;
  }

  return new Promise((resolve) => {
    let stopping = false;
    const stop = async () => {
      if (stopping) return;
      stopping = true;
      finish(true);
      await proxy.close();
      resolve(0);
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  });
}

export function parseArgs(argv) {
  const out = { rules: [], presets: [], upstreams: {}, command: [] };
  const need = (i, flag) => {
    if (i + 1 >= argv.length) throw new Error(`${flag} needs a value`);
    return argv[i + 1];
  };
  const int = (v, flag) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0) throw new Error(`${flag} must be a whole number`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '--':
        out.command = argv.slice(i + 1);
        i = argv.length;
        break;
      case '-h':
      case '--help':
        out.help = true;
        break;
      case '-v':
      case '--version':
        out.version = true;
        break;
      case '--list-faults':
        out.listFaults = true;
        break;
      case '--list-presets':
        out.listPresets = true;
        break;
      case '--mock':
        out.mock = true;
        break;
      case '--quiet':
        out.quiet = true;
        break;
      case '--verbose':
        out.verbose = true;
        break;
      case '--fault':
        out.rules.push(parseFaultSpec(need(i++, a)));
        break;
      case '--preset': {
        const name = need(i++, a);
        if (!PRESETS[name]) throw new Error(`unknown preset "${name}". Known: ${Object.keys(PRESETS).join(', ')}`);
        out.presets.push(name);
        break;
      }
      case '--upstream': {
        const v = need(i++, a);
        const eq = v.indexOf('=');
        if (eq < 1) throw new Error('--upstream expects provider=url, e.g. openai=https://api.groq.com/openai');
        out.upstreams[v.slice(0, eq)] = v.slice(eq + 1);
        break;
      }
      case '--config':
        out.config = need(i++, a);
        break;
      case '--seed':
        out.seed = int(need(i++, a), a);
        break;
      case '--port':
        out.port = int(need(i++, a), a);
        break;
      case '--host':
        out.host = need(i++, a);
        break;
      case '--mock-delay':
        out.mockDelay = int(need(i++, a), a);
        break;
      case '--report-json':
        out.reportJson = need(i++, a);
        break;
      case '--fail-on':
        out.failOn = need(i++, a);
        break;
      case '--run-timeout':
        out.runTimeout = int(need(i++, a), a);
        break;
      default:
        throw new Error(`unknown option ${a}`);
    }
  }
  return out;
}

function listFaults() {
  const lines = ['Faults (use with --fault name[,param=value...] or the x-chaos-fault header)', ''];
  for (const [name, f] of Object.entries(FAULTS)) {
    const params = Object.entries(f.defaults).map(([k, v]) => `${k}=${v}`).join(', ');
    lines.push(`  ${name}${f.scope === 'stream' ? '  (streaming requests only)' : ''}`);
    lines.push(`      ${f.summary}`);
    if (params) lines.push(`      parameters: ${params}`);
    lines.push('');
  }
  return lines.join('\n');
}

function listPresets() {
  const lines = ['Presets (use with --preset name)', ''];
  for (const [name, p] of Object.entries(PRESETS)) {
    lines.push(`  ${name.padEnd(14)} ${p.summary}`);
    for (const r of p.rules) lines.push(`  ${' '.repeat(14)}   ${r.fault} p=${r.probability}${r.params ? ' ' + Object.entries(r.params).map(([k, v]) => `${k}=${v}`).join(' ') : ''}`);
    lines.push('');
  }
  return lines.join('\n');
}
