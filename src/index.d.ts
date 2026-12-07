import type { Server } from 'node:http';

export type Provider = 'openai' | 'openai-responses' | 'anthropic' | 'gemini' | 'unknown';

export type FaultName =
  | 'rate_limit'
  | 'overloaded'
  | 'server_error'
  | 'timeout'
  | 'slow_first_token'
  | 'stream_cut'
  | 'stream_stall'
  | 'stream_error'
  | 'malformed_tool_call'
  | 'refusal'
  | 'empty_response'
  | 'max_tokens';

export type PresetName = 'flaky' | 'outage' | 'rate-limited' | 'bad-streams' | 'bad-output';

export interface FaultRule {
  fault: FaultName;
  /** 0..1, default 1 */
  probability?: number;
  match?: { provider?: Provider; model?: string; path?: string; stream?: boolean };
  /** Fire on every nth matching request */
  nth?: number;
  /** Skip the first N matching requests */
  after?: number;
  /** Fire at most this many times */
  times?: number;
  /** Fault parameters, e.g. { retryAfter: 5 } or { afterEvents: 3, mode: 'reset' } */
  params?: Record<string, string | number | boolean>;
}

export interface ChaosProxyOptions {
  /** Default 8787. 0 picks a free port. */
  port?: number;
  /** Default 127.0.0.1 */
  host?: string;
  /** Answer locally instead of calling the real APIs */
  mock?: boolean;
  /** Delay between mock stream events, default 30 */
  mockDelayMs?: number;
  /** Seed for repeatable random faults */
  seed?: number;
  preset?: PresetName | PresetName[];
  rules?: FaultRule[];
  /** Override where each provider is sent. `default` catches unrecognised paths. */
  upstreams?: Partial<Record<Provider | 'default', string>>;
  quiet?: boolean;
  log?: (line: string) => void;
  observer?: { recoveryWindowMs?: number; stormAttempts?: number; hangLimitMs?: number };
}

export type Severity = 'high' | 'warn' | 'info' | 'ok';

export interface Finding {
  id:
    | 'retry_storm'
    | 'retry_after_ignored'
    | 'no_backoff'
    | 'recovered_by_retry'
    | 'fallback_observed'
    | 'no_recovery'
    | 'truncated_answer_accepted'
    | 'client_timeout'
    | 'no_client_timeout'
    | 'handled_bad_output'
    | 'check_bad_output';
  severity: Severity;
  title: string;
  detail: string;
  requests: number[];
}

export interface RequestRecord {
  id: number;
  at: number;
  endedAt: number | null;
  provider: Provider;
  model: string | null;
  stream: boolean;
  path: string;
  fault: FaultName | null;
  params: Record<string, unknown> | null;
  source: 'rule' | 'header' | null;
  applied: boolean | null;
  status: number | null;
  outcome: 'pending' | 'complete' | 'client_aborted' | 'cut';
  note: string | null;
}

export interface ChaosReport {
  startedAt: string;
  durationMs: number;
  requests: number;
  byProvider: Record<string, number>;
  faults: Record<string, { injected: number; notApplicable: number }>;
  findings: Finding[];
  summary: Record<Severity, number>;
  log: RequestRecord[];
}

export interface ChaosProxy {
  url: string;
  port: number;
  host: string;
  server: Server;
  /** final=true: the client is done, so "no retry yet" counts as "never retried" */
  report(final?: boolean): ChaosReport;
  setRules(rules: FaultRule[] | { preset?: PresetName | PresetName[]; rules?: FaultRule[] }): void;
  getRules(): Array<FaultRule & { seen: number; fired: number }>;
  /** Flag every open request as hung, before you stop a client by force */
  markHanging(): void;
  reset(): void;
  close(): Promise<void>;
}

export function createChaosProxy(options?: ChaosProxyOptions): Promise<ChaosProxy>;
export function parseFaultSpec(spec: string): Required<Pick<FaultRule, 'fault' | 'probability' | 'params'>> & FaultRule;
export function validateRule(rule: FaultRule): FaultRule;
export function rulesFromInput(input: unknown): FaultRule[];
export function formatReport(report: ChaosReport): string;
export const FAULTS: Record<FaultName, { scope: 'any' | 'stream'; content: boolean; defaults: Record<string, unknown>; summary: string }>;
export const PRESETS: Record<PresetName, { summary: string; rules: FaultRule[] }>;
export const VERSION: string;
