import {
  isVerdict,
  type DecisionRecord,
  type Observation,
  type UnobservedReason,
  type Verdict,
} from '../src/index.js';

export type Outcome = Verdict | UnobservedReason;

/**
 * Build a record from a compact map of detector id to outcome. A verdict
 * makes an observed run, an unobserved reason makes a gap, and the decision
 * is derived from whether anything was observed blocking.
 */
export function rec(id: string, chainOrder: readonly string[], spec: Record<string, Outcome>): DecisionRecord {
  const observations: Observation[] = chainOrder.map((detectorId) => {
    const outcome = spec[detectorId];
    if (outcome === undefined) {
      throw new Error(`fixture ${id} has no outcome for ${detectorId}`);
    }
    return isVerdict(outcome)
      ? { detectorId, status: 'observed', verdict: outcome }
      : { detectorId, status: 'unobserved', reason: outcome };
  });
  const decision = observations.some((o) => o.status === 'observed' && o.verdict === 'block') ? 'block' : 'allow';
  return { id, decision, chainOrder, observations };
}

/** Repeat a record shape n times with distinct ids. */
export function repeat(
  prefix: string,
  count: number,
  chainOrder: readonly string[],
  spec: Record<string, Outcome>,
): DecisionRecord[] {
  const out: DecisionRecord[] = [];
  for (let i = 0; i < count; i += 1) out.push(rec(`${prefix}-${i}`, chainOrder, spec));
  return out;
}

export const CHAIN = ['keyword', 'url-reputation', 'pii'] as const;

/**
 * The batch the README argues about. Every detector ran on every record, so
 * the naive metric is computable under any order and there is nothing to
 * blame the disagreement on except position.
 */
export function fullyObservedBatch(): DecisionRecord[] {
  return [
    ...repeat('both', 60, CHAIN, { keyword: 'block', 'url-reputation': 'block', pii: 'allow' }),
    ...repeat('kw', 20, CHAIN, { keyword: 'block', 'url-reputation': 'allow', pii: 'allow' }),
    ...repeat('url', 20, CHAIN, { keyword: 'allow', 'url-reputation': 'block', pii: 'allow' }),
  ];
}

/** The same traffic as a production log would record it: keyword first, chain stops. */
export function shortCircuitedBatch(): DecisionRecord[] {
  return [
    ...repeat('kwstop', 80, CHAIN, {
      keyword: 'block',
      'url-reputation': 'short-circuit',
      pii: 'short-circuit',
    }),
    ...repeat('urlstop', 20, CHAIN, { keyword: 'allow', 'url-reputation': 'block', pii: 'short-circuit' }),
  ];
}
