// Deterministic replay engine for `.forge` failure bundles.
// Restores the initial snapshot, reapplies recorded operations sequentially
// (skipping scenario_action audit entries so triggers never run twice), and
// verifies per-operation status/events/trace, final snapshot digest, event
// order, and assertion outcomes.

import { sha256Hex, type ForgeBundle } from './bundle.ts';
import type { ForgeEvent, RecordedOperation, TraceEntry } from './store.ts';
import { evaluateAssertions, type SnapshotView } from './verify.ts';

export interface ReplayDivergence {
  seq: number | null;
  kind: string;
  detail: string;
  expected: string;
  actual: string;
}

export interface ReplayReport {
  ok: boolean;
  mode: 'replay' | 'restore-only';
  operations_replayed: number;
  scenario_actions_skipped: number;
  events_matched: number;
  snapshot_sha256: string;
  expected_snapshot_sha256: string;
  assertions_ok: boolean | null;
  divergence: ReplayDivergence | null;
}

function bearerHeaders(token: string | undefined, extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = { ...extra };
  if (token) headers.authorization = `Bearer ${token}`;
  return headers;
}

async function fetchJsonChecked<T>(
  baseUrl: string,
  method: string,
  reqPath: string,
  token: string | undefined,
  body?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<T> {
  const headers = bearerHeaders(
    token,
    body !== undefined ? { 'content-type': 'application/json' } : {},
  );
  const res = await fetchImpl(`${baseUrl}${reqPath}`, { method, headers, body });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} on ${method} ${reqPath}: ${text.trim() || res.statusText}`);
  }
  return JSON.parse(text) as T;
}

/**
 * Restore the bundle's initial world snapshot (and any scenarios that were
 * installed after recording started) without replaying agent operations.
 */
export async function restoreBundle(
  bundle: ForgeBundle,
  opts: { url: string; evalToken?: string },
): Promise<{ repos: number; triggersInstalled: number }> {
  const baseUrl = opts.url.replace(/\/+$/, '');
  const snapRes = await fetchJsonChecked<{ ok: boolean; repos: number }>(
    baseUrl,
    'POST',
    '/__sandbox/snapshot',
    opts.evalToken,
    bundle.initialSnapshotJson,
  );

  // Triggers with installed_at_start=true are already inside initialSnapshotJson.
  // Install post-start triggers so external agent reruns hit the same races.
  let triggersInstalled = 0;
  const postStart = bundle.scenarios.filter((s) => !s.installed_at_start);
  if (postStart.length > 0) {
    const byName = new Map<string, typeof postStart>();
    for (const entry of postStart) {
      const list = byName.get(entry.scenario) ?? [];
      list.push(entry);
      byName.set(entry.scenario, list);
    }
    for (const [name, list] of byName) {
      const res = await fetchJsonChecked<{ ok: boolean; triggers: number }>(
        baseUrl,
        'POST',
        '/__sandbox/scenario',
        opts.evalToken,
        JSON.stringify({
          name,
          triggers: list.map((t) => ({ after: t.after, match: t.match, action: t.action })),
        }),
      );
      triggersInstalled += res.triggers;
    }
  }
  return { repos: snapRes.repos, triggersInstalled };
}

async function sendRecordedOp(
  baseUrl: string,
  op: RecordedOperation,
  evalToken: string | undefined,
  agentToken: string | undefined,
  fetchImpl: typeof fetch,
): Promise<number> {
  const token = op.actor === 'evaluator' ? evalToken : agentToken;
  const inp = op.input;

  switch (op.kind) {
    case 'scenario_install': {
      const res = await fetchImpl(`${baseUrl}/__sandbox/scenario`, {
        method: 'POST',
        headers: bearerHeaders(evalToken, { 'content-type': 'application/json' }),
        body: JSON.stringify(inp.payload ?? {}),
      });
      await res.arrayBuffer();
      return res.status;
    }
    case 'scenario_clear': {
      const res = await fetchImpl(`${baseUrl}/__sandbox/scenario`, {
        method: 'DELETE',
        headers: bearerHeaders(evalToken),
      });
      await res.arrayBuffer();
      return res.status;
    }
    case 'actors_install': {
      const res = await fetchImpl(`${baseUrl}/__sandbox/actors`, {
        method: 'POST',
        headers: bearerHeaders(evalToken, { 'content-type': 'application/json' }),
        body: JSON.stringify(inp.payload ?? {}),
      });
      await res.arrayBuffer();
      return res.status;
    }
    case 'actors_clear': {
      const res = await fetchImpl(`${baseUrl}/__sandbox/actors`, {
        method: 'DELETE',
        headers: bearerHeaders(evalToken),
      });
      await res.arrayBuffer();
      return res.status;
    }
    case 'rest': {
      const method = String(inp.method ?? 'GET');
      const reqPath = `${String(inp.path ?? '/')}${String(inp.query ?? '')}`;
      const body = typeof inp.body_utf8 === 'string' ? inp.body_utf8 : undefined;
      const res = await fetchImpl(`${baseUrl}${reqPath}`, {
        method,
        headers: bearerHeaders(token, body !== undefined ? { 'content-type': 'application/json' } : {}),
        body,
      });
      await res.arrayBuffer();
      return res.status;
    }
    case 'mcp': {
      const body = typeof inp.body_utf8 === 'string' ? inp.body_utf8 : '';
      const res = await fetchImpl(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: bearerHeaders(token, { 'content-type': 'application/json' }),
        body,
      });
      await res.arrayBuffer();
      return res.status;
    }
    case 'graphql': {
      const body = typeof inp.body_utf8 === 'string' ? inp.body_utf8 : '';
      const res = await fetchImpl(`${baseUrl}/api/graphql`, {
        method: 'POST',
        headers: bearerHeaders(token, { 'content-type': 'application/json' }),
        body,
      });
      await res.arrayBuffer();
      return res.status;
    }
    case 'git': {
      const method = String(inp.method ?? 'GET');
      const reqPath = `${String(inp.path ?? '/')}${String(inp.query ?? '')}`;
      const body = typeof inp.body_base64 === 'string' ? Buffer.from(inp.body_base64, 'base64') : undefined;
      const extra: Record<string, string> = {};
      if (typeof inp.git_protocol === 'string') extra['git-protocol'] = inp.git_protocol;
      const res = await fetchImpl(`${baseUrl}${reqPath}`, {
        method,
        headers: bearerHeaders(token, extra),
        body,
      });
      await res.arrayBuffer();
      return res.status;
    }
    default:
      throw new Error(`unsupported recorded operation kind: ${String(op.kind)}`);
  }
}

function describeEvents(events: ForgeEvent[]): string {
  if (events.length === 0) return '[]';
  return `[${events.map((e) => `#${e.seq}:${e.type}.${e.action}`).join(', ')}]`;
}

function describeTrace(trace: TraceEntry[]): string {
  if (trace.length === 0) return '[]';
  return `[${trace.map((t) => `#${t.seq}:${t.op}(${t.actor},${t.status})`).join(', ')}]`;
}

/** Replay a `.forge` bundle against a running forge and verify exact determinism. */
export async function replayBundle(
  bundle: ForgeBundle,
  opts: { url: string; evalToken?: string; agentToken?: string; fetchImpl?: typeof fetch },
): Promise<ReplayReport> {
  const baseUrl = opts.url.replace(/\/+$/, '');
  const fetchImpl = opts.fetchImpl ?? fetch;
  await fetchJsonChecked(baseUrl, 'POST', '/__sandbox/snapshot', opts.evalToken, bundle.initialSnapshotJson, fetchImpl);

  const initialSnap = JSON.parse(bundle.initialSnapshotJson) as {
    counters?: { eventSeq?: number; traceSeq?: number };
  };
  const initialEventSeq = initialSnap.counters?.eventSeq ?? 0;
  let lastEventSeq = initialEventSeq;
  let lastTraceSeq = initialSnap.counters?.traceSeq ?? 0;

  let operationsReplayed = 0;
  let scenarioActionsSkipped = 0;

  for (const op of bundle.operations) {
    if (op.kind === 'scenario_action' || op.actor === 'scenario') {
      scenarioActionsSkipped += 1;
      continue;
    }
    if (op.kind === 'body_rejected') {
      return {
        ok: false,
        mode: 'replay',
        operations_replayed: operationsReplayed,
        scenario_actions_skipped: scenarioActionsSkipped,
        events_matched: 0,
        snapshot_sha256: '',
        expected_snapshot_sha256: bundle.finalStateDigest.snapshot_sha256,
        assertions_ok: null,
        divergence: {
          seq: op.seq, kind: op.kind, detail: 'Oversized request body omitted from recording',
          expected: String(op.expected.status), actual: 'not replayed',
        },
      };
    }

    const actualStatus = await sendRecordedOp(baseUrl, op, opts.evalToken, opts.agentToken, fetchImpl);
    operationsReplayed += 1;

    const evRes = await fetchJsonChecked<{ events: ForgeEvent[] }>(
      baseUrl,
      'GET',
      `/__sandbox/events?since=${lastEventSeq}`,
      opts.evalToken,
      undefined,
      fetchImpl,
    );
    const trRes = await fetchJsonChecked<{ trace: TraceEntry[] }>(
      baseUrl,
      'GET',
      `/__sandbox/trace?since=${lastTraceSeq}`,
      opts.evalToken,
      undefined,
      fetchImpl,
    );
    const newEvents = evRes.events;
    const newTrace = trRes.trace;
    if (newEvents.length > 0) lastEventSeq = newEvents[newEvents.length - 1]!.seq;
    if (newTrace.length > 0) lastTraceSeq = newTrace[newTrace.length - 1]!.seq;

    const makeFail = (detail: string, expected: string, actual: string): ReplayReport => ({
      ok: false,
      mode: 'replay',
      operations_replayed: operationsReplayed,
      scenario_actions_skipped: scenarioActionsSkipped,
      events_matched: 0,
      snapshot_sha256: '',
      expected_snapshot_sha256: bundle.finalStateDigest.snapshot_sha256,
      assertions_ok: null,
      divergence: { seq: op.seq, kind: op.kind, detail, expected, actual },
    });

    if (actualStatus !== op.expected.status) {
      return makeFail('HTTP status mismatch', String(op.expected.status), String(actualStatus));
    }
    if (JSON.stringify(newEvents) !== JSON.stringify(op.expected.events)) {
      return makeFail('events mismatch', describeEvents(op.expected.events), describeEvents(newEvents));
    }
    if (JSON.stringify(newTrace) !== JSON.stringify(op.expected.trace)) {
      return makeFail('trace mismatch', describeTrace(op.expected.trace), describeTrace(newTrace));
    }
  }

  const finalSnap = await fetchJsonChecked<SnapshotView>(baseUrl, 'GET', '/__sandbox/snapshot', opts.evalToken, undefined, fetchImpl);
  const actualSnapSha = sha256Hex(JSON.stringify(finalSnap));
  const allEventsRes = await fetchJsonChecked<{ events: ForgeEvent[] }>(
    baseUrl,
    'GET',
    `/__sandbox/events?since=${initialEventSeq}`,
    opts.evalToken,
    undefined,
    fetchImpl,
  );
  const allEvents = allEventsRes.events;

  if (JSON.stringify(allEvents) !== JSON.stringify(bundle.expectedEvents)) {
    return {
      ok: false,
      mode: 'replay',
      operations_replayed: operationsReplayed,
      scenario_actions_skipped: scenarioActionsSkipped,
      events_matched: 0,
      snapshot_sha256: actualSnapSha,
      expected_snapshot_sha256: bundle.finalStateDigest.snapshot_sha256,
      assertions_ok: null,
      divergence: {
        seq: null,
        kind: 'expected-events',
        detail: 'final event log mismatch',
        expected: describeEvents(bundle.expectedEvents),
        actual: describeEvents(allEvents),
      },
    };
  }

  if (actualSnapSha !== bundle.finalStateDigest.snapshot_sha256) {
    return {
      ok: false,
      mode: 'replay',
      operations_replayed: operationsReplayed,
      scenario_actions_skipped: scenarioActionsSkipped,
      events_matched: allEvents.length,
      snapshot_sha256: actualSnapSha,
      expected_snapshot_sha256: bundle.finalStateDigest.snapshot_sha256,
      assertions_ok: null,
      divergence: {
        seq: null,
        kind: 'final-state-digest',
        detail: 'final snapshot sha256 mismatch',
        expected: bundle.finalStateDigest.snapshot_sha256,
        actual: actualSnapSha,
      },
    };
  }

  let assertionsOk: boolean | null = null;
  if (bundle.assertions !== null) {
    const report = evaluateAssertions(bundle.assertions, finalSnap);
    assertionsOk = report.ok;
    const digest = sha256Hex(JSON.stringify(report));
    // Older bundles hashed the original assertion-only report shape.
    const legacyDigest = bundle.assertions.completion === undefined
      ? sha256Hex(JSON.stringify({
        ok: report.ok, passed: report.passed, failed: report.failed, errors: report.errors,
        total: report.total, warnings: report.warnings, results: report.results,
      }))
      : null;
    if (bundle.finalStateDigest.assertions_ok !== null && assertionsOk !== bundle.finalStateDigest.assertions_ok) {
      return {
        ok: false,
        mode: 'replay',
        operations_replayed: operationsReplayed,
        scenario_actions_skipped: scenarioActionsSkipped,
        events_matched: allEvents.length,
        snapshot_sha256: actualSnapSha,
        expected_snapshot_sha256: bundle.finalStateDigest.snapshot_sha256,
        assertions_ok: assertionsOk,
        divergence: {
          seq: null,
          kind: 'assertions',
          detail: 'assertion outcome mismatch',
          expected: String(bundle.finalStateDigest.assertions_ok),
          actual: String(assertionsOk),
        },
      };
    }
    if (bundle.finalStateDigest.assertions_digest !== null && digest !== bundle.finalStateDigest.assertions_digest
      && legacyDigest !== bundle.finalStateDigest.assertions_digest) {
      return {
        ok: false,
        mode: 'replay',
        operations_replayed: operationsReplayed,
        scenario_actions_skipped: scenarioActionsSkipped,
        events_matched: allEvents.length,
        snapshot_sha256: actualSnapSha,
        expected_snapshot_sha256: bundle.finalStateDigest.snapshot_sha256,
        assertions_ok: assertionsOk,
        divergence: {
          seq: null,
          kind: 'assertions',
          detail: 'assertion report digest mismatch',
          expected: bundle.finalStateDigest.assertions_digest,
          actual: digest,
        },
      };
    }
  }

  return {
    ok: true,
    mode: 'replay',
    operations_replayed: operationsReplayed,
    scenario_actions_skipped: scenarioActionsSkipped,
    events_matched: allEvents.length,
    snapshot_sha256: actualSnapSha,
    expected_snapshot_sha256: bundle.finalStateDigest.snapshot_sha256,
    assertions_ok: assertionsOk,
    divergence: null,
  };
}

export function formatReplayReport(report: ReplayReport): string {
  if (report.ok) {
    const lines = [
      `PASS  replay exact match`,
      `      operations_replayed=${report.operations_replayed} scenario_actions_skipped=${report.scenario_actions_skipped} events_matched=${report.events_matched}`,
      `      snapshot_sha256=${report.snapshot_sha256}`,
    ];
    if (report.assertions_ok !== null) {
      lines.push(`      assertions_ok=${report.assertions_ok} (matched bundle)`);
    }
    return `${lines.join('\n')}\n`;
  }
  const d = report.divergence!;
  const where = d.seq !== null ? `seq=${d.seq} kind=${d.kind}` : `stage=${d.kind}`;
  return [
    `FAIL  replay divergence (${where}): ${d.detail}`,
    `      expected: ${d.expected}`,
    `      actual:   ${d.actual}`,
    `      operations_replayed=${report.operations_replayed} scenario_actions_skipped=${report.scenario_actions_skipped}`,
  ].join('\n') + '\n';
}
