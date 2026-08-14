import { BlameError, type Decision, type DecisionRecord, type UnobservedRun } from './types.js';
import { normalizeRecord, type NormalizedRecord } from './validate.js';

/**
 * What one pass through the chain establishes about who caused the outcome.
 *
 * `sole` and `overdetermined` are the two answers a fully observed block can
 * have, and they are not points on a scale. In a chain that blocks when any
 * detector blocks, a detector is a but for cause of the block only when it is
 * the only blocker: with two blockers, removing either one changes nothing,
 * so neither is necessary and neither can carry the blame. Reporting one of
 * them anyway is what turns a chart into a function of chain order.
 *
 * `undetermined` is the answer this module adds. One observed blocker plus at
 * least one detector that never ran means the true blocker set is somewhere
 * between "just this one" and "this one plus every gap", and which of those
 * it is decides whether the detector was necessary. Naming it decisive
 * anyway is a guess dressed as a measurement.
 */
export type AttributionKind = 'sole' | 'overdetermined' | 'undetermined' | 'clean' | 'unverified';

/**
 * Bounds on how much of one decision a detector is responsible for.
 *
 * `observedOnly` is the number the rest of the industry reports: split the
 * decision evenly across the detectors that were seen blocking. It is the
 * Shapley value of the game where a coalition blocks if it contains any
 * blocker, which is why the even split is not an arbitrary convention. It is
 * also conditional on an assumption nobody states out loud, namely that every
 * detector which did not run would have allowed.
 *
 * `lower` and `upper` drop that assumption. `lower` assumes every gap would
 * have blocked, which maximally dilutes an observed blocker's share, and
 * `upper` assumes every gap would have allowed. When nothing was skipped the
 * three numbers coincide and the interval collapses to a point, which is the
 * signal that the measurement is worth acting on.
 */
export interface ShareBound {
  readonly lower: number;
  readonly upper: number;
  readonly observedOnly: number;
}

export interface Blame {
  readonly id: string;
  readonly decision: Decision;
  readonly kind: AttributionKind;
  /**
   * The one detector without which this decision would have gone the other
   * way. Null whenever that detector is not established, which includes both
   * the overdetermined case (several blockers, none necessary) and the
   * undetermined case (one observed blocker, unknown company).
   */
  readonly decisive: string | null;
  /** Every detector observed returning block, sorted by id. */
  readonly blockers: readonly string[];
  /** The blockers other than `decisive`, so `sole` has none and the rest have all. */
  readonly concurring: readonly string[];
  /** Detectors that ran and did not block, sorted by id. */
  readonly nonBlocking: readonly string[];
  /** Detectors that produced no verdict, sorted by id, with the reason each did not. */
  readonly unobserved: readonly UnobservedRun[];
  /** True when every detector in the chain produced a verdict. */
  readonly certain: boolean;
  /** Per detector share bounds, keyed by detector id, covering the whole chain. */
  readonly share: ReadonlyMap<string, ShareBound>;
  /** One sentence of plain text, safe to put in a log line. */
  readonly explain: string;
}

const ZERO: ShareBound = { lower: 0, upper: 0, observedOnly: 0 };

/**
 * Attribute one decision without consulting chain order.
 *
 * The function never reads `chainOrder` except to enumerate the roster. That
 * is the entire design: run the same input through a chain arranged any way
 * you like, and as long as the same detectors reach the same verdicts, this
 * returns the same answer. `firstBlockerUnder` in rollup.ts exists to compute
 * the order dependent number on purpose, so the two can be compared.
 */
export function attribute(record: DecisionRecord | NormalizedRecord): Blame {
  const normalized = isNormalized(record) ? record : normalizeRecord(record);
  const { id, decision, blockers, unobserved, nonBlocking, chainOrder } = normalized;

  const k = blockers.length;
  const u = unobserved.length;
  const share = new Map<string, ShareBound>();

  if (decision === 'allow') {
    // Nothing was blamed, so nothing carries share. The interesting fact
    // about an allow is whether it was actually checked, which is `kind`.
    for (const detectorId of chainOrder) share.set(detectorId, ZERO);
    const kind: AttributionKind = u === 0 ? 'clean' : 'unverified';
    return {
      id,
      decision,
      kind,
      decisive: null,
      blockers: [],
      concurring: [],
      nonBlocking: nonBlocking.map((o) => o.detectorId),
      unobserved,
      certain: u === 0,
      share,
      explain:
        kind === 'clean'
          ? `Input ${id} was allowed after all ${chainOrder.length} detectors in the chain returned a verdict.`
          : `Input ${id} was allowed, but ${u} of ${chainOrder.length} detectors never returned a verdict ` +
            `(${describeGaps(unobserved)}), so the chain did not clear it, it only failed to stop it.`,
    };
  }

  for (const detectorId of chainOrder) {
    const observation = normalized.byId.get(detectorId);
    if (observation === undefined) continue;
    if (observation.status === 'unobserved') {
      // A detector that did not run could have been a blocker, and in the
      // best case for it the other gaps stayed quiet, leaving k + 1 blockers.
      // Its floor is zero because it may equally have allowed.
      share.set(detectorId, { lower: 0, upper: 1 / (k + 1), observedOnly: 0 });
    } else if (observation.verdict === 'block') {
      share.set(detectorId, { lower: 1 / (k + u), upper: 1 / k, observedOnly: 1 / k });
    } else {
      share.set(detectorId, ZERO);
    }
  }

  let kind: AttributionKind;
  let decisive: string | null;
  if (k >= 2) {
    // Extra blockers hiding in the gaps cannot rescue necessity here: adding
    // blockers to a set of two or more leaves every member unnecessary. So
    // this verdict is final even though the record is incomplete.
    kind = 'overdetermined';
    decisive = null;
  } else if (u === 0) {
    kind = 'sole';
    decisive = blockers[0] ?? null;
  } else {
    kind = 'undetermined';
    decisive = null;
  }

  const only = blockers[0];
  const explain =
    kind === 'sole' && decisive !== null
      ? `Input ${id} was blocked by ${decisive} alone, and every other detector in the chain returned a ` +
        `verdict, so removing ${decisive} would have let this input through.`
      : kind === 'overdetermined'
        ? `Input ${id} was blocked by ${k} detectors (${blockers.join(', ')}), so no single one of them was ` +
          `necessary and the block cannot be charged to any of them.`
        : `Input ${id} was blocked by ${only ?? 'an unnamed detector'}, but ${u} ` +
          `${u === 1 ? 'detector' : 'detectors'} never ran (${describeGaps(unobserved)}), so whether ` +
          `${only ?? 'it'} was the only thing standing in the way is unknown.`;

  return {
    id,
    decision,
    kind,
    decisive,
    blockers,
    concurring: decisive === null ? blockers : blockers.filter((b) => b !== decisive),
    nonBlocking: nonBlocking.map((o) => o.detectorId),
    unobserved,
    certain: u === 0,
    share,
    explain,
  };
}

function describeGaps(unobserved: readonly UnobservedRun[]): string {
  return unobserved.map((o) => `${o.detectorId}: ${o.reason}`).join('; ');
}

function isNormalized(value: DecisionRecord | NormalizedRecord): value is NormalizedRecord {
  return 'byId' in value && value.byId instanceof Map;
}

/**
 * The order dependent attribution, computed deliberately so it can be
 * compared against the order independent one.
 *
 * This is the naive metric: walk the chain and blame whichever detector
 * returned block first. It is reproduced here rather than described in a
 * comment because the only convincing way to show a chart is measuring
 * position is to recompute it under a second position and watch it move.
 *
 * It refuses on any record where a detector before the first observed
 * blocker never ran. That refusal is not pedantry: had that detector run, it
 * might have blocked first and taken the credit, so the naive number is not
 * merely uncertain there, it is uncomputable. Every short circuited log has
 * this shape under at least one candidate order, which is the practical
 * reason nobody can honestly re run last quarter's attribution against a
 * proposed reordering.
 */
export function firstBlockerUnder(record: DecisionRecord | NormalizedRecord, order: readonly string[]): string {
  const normalized = isNormalized(record) ? record : normalizeRecord(record);
  if (normalized.decision !== 'block') {
    throw new BlameError(
      `Record ${JSON.stringify(normalized.id)} was allowed, so there is no first blocker to name. Filter to ` +
        `blocked records before asking for a block reason, otherwise allows quietly join the denominator of a ` +
        `chart about blocks.`,
      'invalidRecord',
    );
  }
  assertSameRoster(normalized, order);

  const skipped: string[] = [];
  for (const detectorId of order) {
    const observation = normalized.byId.get(detectorId);
    if (observation === undefined) continue;
    if (observation.status === 'unobserved') {
      skipped.push(`${detectorId} (${observation.reason})`);
      continue;
    }
    if (observation.verdict === 'block') {
      if (skipped.length > 0) {
        throw new BlameError(
          `Record ${JSON.stringify(normalized.id)} cannot be attributed under the order [${order.join(', ')}] ` +
            `because ${skipped.join(', ')} would have run before ${detectorId} and never produced a verdict. ` +
            `First blocker attribution has to know what every earlier detector concluded, since any of them ` +
            `blocking would have taken the credit instead. Re run this input with the whole chain evaluated, or ` +
            `exclude the record and report how many you excluded.`,
          'unobservable',
        );
      }
      return detectorId;
    }
  }

  throw new BlameError(
    `Record ${JSON.stringify(normalized.id)} is a block, yet walking the order [${order.join(', ')}] found no ` +
      `detector that returned block. This should have been impossible to construct, so the record was probably ` +
      `mutated after validation.`,
    'invalidRecord',
  );
}

function assertSameRoster(record: NormalizedRecord, order: readonly string[]): void {
  const seen = new Set<string>();
  for (const detectorId of order) {
    if (seen.has(detectorId)) {
      throw new BlameError(
        `The proposed order [${order.join(', ')}] lists ${JSON.stringify(detectorId)} more than once. An order ` +
          `is a permutation of the chain, so every detector appears exactly once.`,
        'invalidOptions',
      );
    }
    seen.add(detectorId);
    if (!record.positions.has(detectorId)) {
      throw new BlameError(
        `The proposed order names detector ${JSON.stringify(detectorId)}, which record ` +
          `${JSON.stringify(record.id)} does not contain. Its chain was [${record.chainOrder.join(', ')}]. ` +
          `Comparing a chart across records with different rosters compares different denominators, so restrict ` +
          `the comparison to records from one chain configuration.`,
        'invalidChain',
      );
    }
  }
  const absent = record.chainOrder.filter((detectorId) => !seen.has(detectorId));
  if (absent.length > 0) {
    throw new BlameError(
      `The proposed order [${order.join(', ')}] leaves out ${absent.map((d) => JSON.stringify(d)).join(', ')}, ` +
        `which record ${JSON.stringify(record.id)} ran. Dropping a detector from the order is a different ` +
        `question from moving it, and the answers differ, so removal is asked with removalImpact instead.`,
      'invalidChain',
    );
  }
}
