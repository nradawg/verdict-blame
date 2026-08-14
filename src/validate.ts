import {
  BlameError,
  isUnobservedReason,
  isVerdict,
  type BlameErrorCode,
  type Decision,
  type DecisionRecord,
  type Observation,
  type ObservedRun,
  type UnobservedRun,
} from './types.js';

/**
 * A record that has been checked once, with the two sets every downstream
 * consumer needs already derived.
 *
 * WHY the derived sets live here rather than in each consumer: `blockers` and
 * `unobserved` are the inputs to every attribution decision in this module,
 * and rebuilding them at each call site is exactly how the "a detector that
 * did not run counts as a pass" bug gets reintroduced. A filter written in a
 * hurry reads `o.verdict === 'block'` over a loosely typed array, an
 * unobserved entry has no `verdict` field, and the detector silently joins
 * the clean set. Deriving the sets once, next to the validation that proves
 * they cover the whole chain, removes that opportunity.
 */
export interface NormalizedRecord {
  readonly id: string;
  readonly decision: Decision;
  readonly chainOrder: readonly string[];
  /** Detector id to its index in `chainOrder`. */
  readonly positions: ReadonlyMap<string, number>;
  /** Observations aligned to `chainOrder`, one per position. */
  readonly observations: readonly Observation[];
  readonly byId: ReadonlyMap<string, Observation>;
  /** Ids of detectors observed returning block, sorted lexicographically. */
  readonly blockers: readonly string[];
  /** Detectors that ran and did not block, sorted by id. */
  readonly nonBlocking: readonly ObservedRun[];
  /** Detectors that produced no verdict at all, sorted by id. */
  readonly unobserved: readonly UnobservedRun[];
}

function fail(code: BlameErrorCode, message: string): never {
  throw new BlameError(message, code);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readOptionalLatency(raw: Record<string, unknown>, recordId: string, detectorId: string): number | undefined {
  const value = raw['latencyMs'];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    fail(
      'invalidRecord',
      `Record ${JSON.stringify(recordId)} gives detector ${JSON.stringify(detectorId)} a latencyMs of ` +
        `${JSON.stringify(value)}, which is not a finite number of milliseconds at or above zero. Latency is ` +
        `summed and averaged across a rollup, and one NaN or Infinity poisons every aggregate it touches ` +
        `without failing any comparison, so the number comes out wrong instead of coming out missing. Omit ` +
        `latencyMs when you did not measure it rather than passing a placeholder.`,
    );
  }
  return value;
}

/**
 * Turn untrusted input into a record this module is willing to reason about.
 *
 * Records normally arrive as parsed JSON from a log pipeline, so nothing here
 * may assume the declared TypeScript types actually hold. Every refusal below
 * exists because the alternative is a plausible looking number rather than an
 * error.
 */
export function normalizeRecord(input: unknown): NormalizedRecord {
  if (!isPlainObject(input)) {
    fail(
      'invalidRecord',
      `A decision record has to be a plain object with id, decision, chainOrder and observations, but this ` +
        `one is ${input === null ? 'null' : Array.isArray(input) ? 'an array' : typeof input}. Records usually ` +
        `arrive as parsed JSON, so a wrong shape here normally means a log line was truncated or a list of ` +
        `records was passed where a single record was expected.`,
    );
  }

  const rawId = input['id'];
  if (typeof rawId !== 'string' || rawId.length === 0) {
    fail(
      'invalidRecord',
      `A decision record needs a non empty string id, and this one has ${JSON.stringify(rawId)}. The id is how ` +
        `every error message and every audit sample points back at a specific input, so a record without one ` +
        `cannot be investigated once it has been aggregated. Use whatever key your request log already has.`,
    );
  }
  const id = rawId;

  const rawDecision = input['decision'];
  if (rawDecision !== 'block' && rawDecision !== 'allow') {
    fail(
      'invalidRecord',
      `Record ${JSON.stringify(id)} has a decision of ${JSON.stringify(rawDecision)}, but the only outcomes a ` +
        `chain can reach are "block" and "allow". A detector may abstain, an outcome may not. If your chain has ` +
        `a third terminal state such as "review", record it as the decision your system actually enforced and ` +
        `keep the review flag beside the record.`,
    );
  }
  const decision: Decision = rawDecision;

  const rawChain = input['chainOrder'];
  if (!Array.isArray(rawChain)) {
    fail(
      'invalidChain',
      `Record ${JSON.stringify(id)} has a chainOrder of type ${typeof rawChain} instead of an array of detector ` +
        `ids. chainOrder is the roster of detectors the chain was configured with on this request, including ` +
        `the ones that never ran, and without it there is no way to tell a detector that was absent from a ` +
        `detector that was skipped.`,
    );
  }
  if (rawChain.length === 0) {
    fail(
      'invalidChain',
      `Record ${JSON.stringify(id)} has an empty chainOrder. Every rollup divides a detector's counts by the ` +
        `number of records that detector was configured for, so a record with no roster quietly drops out of ` +
        `every denominator and inflates every share it should have diluted. List the detector ids the chain was ` +
        `built with, even the ones that were disabled.`,
    );
  }

  const positions = new Map<string, number>();
  const chainOrder: string[] = [];
  for (let i = 0; i < rawChain.length; i += 1) {
    const entry = rawChain[i];
    if (typeof entry !== 'string' || entry.length === 0) {
      fail(
        'invalidChain',
        `Record ${JSON.stringify(id)} has ${JSON.stringify(entry)} at chainOrder position ${i}, which is not a ` +
          `non empty detector id. Detector ids are the join key between a record, a rollup and a removal ` +
          `decision, so an empty or non string id would merge unrelated detectors into one row.`,
      );
    }
    const existing = positions.get(entry);
    if (existing !== undefined) {
      fail(
        'invalidChain',
        `Record ${JSON.stringify(id)} lists detector ${JSON.stringify(entry)} at chainOrder positions ` +
          `${existing} and ${i}. Position has to be unique because short circuit reasoning asks which detectors ` +
          `came before a stop, and a detector at two positions is both before and after it. If the same engine ` +
          `really runs twice, give the two stages distinct ids such as ${JSON.stringify(entry + '-pass1')} and ` +
          `${JSON.stringify(entry + '-pass2')}.`,
      );
    }
    positions.set(entry, i);
    chainOrder.push(entry);
  }

  const rawObservations = input['observations'];
  if (!Array.isArray(rawObservations)) {
    fail(
      'invalidRecord',
      `Record ${JSON.stringify(id)} has observations of type ${typeof rawObservations} instead of an array. ` +
        `The observations array is the only place a detector's outcome is written down, and this module refuses ` +
        `to infer one from the final decision.`,
    );
  }

  const byId = new Map<string, Observation>();
  for (let i = 0; i < rawObservations.length; i += 1) {
    const raw = rawObservations[i];
    if (!isPlainObject(raw)) {
      fail(
        'invalidRecord',
        `Record ${JSON.stringify(id)} has a non object at observations position ${i}. Each observation is an ` +
          `object naming one detector and either the verdict it returned or the reason it produced none.`,
      );
    }
    const detectorId = raw['detectorId'];
    if (typeof detectorId !== 'string' || detectorId.length === 0) {
      fail(
        'invalidRecord',
        `Record ${JSON.stringify(id)} has an observation at position ${i} whose detectorId is ` +
          `${JSON.stringify(detectorId)} rather than a non empty string. Without an id the observation cannot ` +
          `be matched to a chain position, and an unmatched observation is indistinguishable from a missing one.`,
      );
    }
    if (!positions.has(detectorId)) {
      fail(
        'unknownDetector',
        `Record ${JSON.stringify(id)} carries an observation for detector ${JSON.stringify(detectorId)}, which ` +
          `does not appear in its chainOrder of [${chainOrder.join(', ')}]. Either the detector ran outside the ` +
          `configured chain, which the record needs to say by listing it in chainOrder, or the id is misspelled ` +
          `on one of the two sides.`,
      );
    }
    if (byId.has(detectorId)) {
      fail(
        'invalidRecord',
        `Record ${JSON.stringify(id)} has two observations for detector ${JSON.stringify(detectorId)}. Two ` +
          `outcomes for one detector on one input have no defined resolution, and picking either one would make ` +
          `attribution depend on array order, which is the exact dependence this module exists to remove.`,
      );
    }

    const status = raw['status'];
    if (status === 'observed') {
      const verdict = raw['verdict'];
      if (!isVerdict(verdict)) {
        fail(
          'invalidRecord',
          `Record ${JSON.stringify(id)} says detector ${JSON.stringify(detectorId)} was observed but gives its ` +
            `verdict as ${JSON.stringify(verdict)}. An observed run has to report "block", "allow" or ` +
            `"abstain". If the detector crashed or timed out, record it with status "unobserved" and reason ` +
            `"error" instead, because a failed run is not a clean run.`,
        );
      }
      const latencyMs = readOptionalLatency(raw, id, detectorId);
      const run: ObservedRun = {
        detectorId,
        status: 'observed',
        verdict,
        ...(latencyMs === undefined ? {} : { latencyMs }),
      };
      byId.set(detectorId, run);
    } else if (status === 'unobserved') {
      const reason = raw['reason'];
      if (!isUnobservedReason(reason)) {
        fail(
          'invalidRecord',
          `Record ${JSON.stringify(id)} says detector ${JSON.stringify(detectorId)} was unobserved but gives ` +
            `its reason as ${JSON.stringify(reason)}. The reason has to be "short-circuit", "disabled", ` +
            `"budget-exhausted" or "error", because a rollup can ask you to reverse a short circuit and cannot ` +
            `ask you to reverse an outage, and a gap with no reason gets read as neither.`,
        );
      }
      const detail = raw['detail'];
      if (detail !== undefined && typeof detail !== 'string') {
        fail(
          'invalidRecord',
          `Record ${JSON.stringify(id)} gives detector ${JSON.stringify(detectorId)} a detail of type ` +
            `${typeof detail} instead of a string. detail is free text for a human reading a sample, so pass ` +
            `the error message itself rather than the error object.`,
        );
      }
      const latencyMs = readOptionalLatency(raw, id, detectorId);
      const run: UnobservedRun = {
        detectorId,
        status: 'unobserved',
        reason,
        ...(detail === undefined ? {} : { detail }),
        ...(latencyMs === undefined ? {} : { latencyMs }),
      };
      byId.set(detectorId, run);
    } else {
      fail(
        'invalidRecord',
        `Record ${JSON.stringify(id)} gives detector ${JSON.stringify(detectorId)} a status of ` +
          `${JSON.stringify(status)}, and the only two statuses are "observed" and "unobserved". This split is ` +
          `the whole point of the record: a detector that ran and cleared the input and a detector that never ` +
          `looked at it are different facts, and collapsing them is what makes a redundancy audit read a gap as ` +
          `evidence of safety.`,
      );
    }
  }

  const missing = chainOrder.filter((detectorId) => !byId.has(detectorId));
  if (missing.length > 0) {
    fail(
      'invalidRecord',
      `Record ${JSON.stringify(id)} has no observation for ${missing.length === 1 ? 'detector' : 'detectors'} ` +
        `${missing.map((d) => JSON.stringify(d)).join(', ')}, which chainOrder says ${
          missing.length === 1 ? 'was' : 'were'
        } part of the chain. This module will not fill the gap in, because every default is wrong: treating it ` +
        `as an allow credits the detector with clearing an input it never saw, and dropping it from the chain ` +
        `hides that coverage was incomplete. Emit an explicit unobserved entry with the reason the detector ` +
        `produced nothing.`,
    );
  }

  const observations = chainOrder.map((detectorId) => {
    const found = byId.get(detectorId);
    /* istanbul ignore next: `missing` above proves every id resolves. */
    if (found === undefined) {
      fail('invalidRecord', `Record ${JSON.stringify(id)} lost the observation for ${JSON.stringify(detectorId)}.`);
    }
    return found;
  });

  const blockers: string[] = [];
  const nonBlocking: ObservedRun[] = [];
  const unobserved: UnobservedRun[] = [];
  for (const observation of observations) {
    if (observation.status === 'observed') {
      if (observation.verdict === 'block') blockers.push(observation.detectorId);
      else nonBlocking.push(observation);
    } else {
      unobserved.push(observation);
    }
  }
  // Sorting by id, not by chain position, is deliberate. Anything downstream
  // that reads element zero of this list gets an answer that does not move
  // when the chain is reordered for a latency win.
  blockers.sort();
  nonBlocking.sort((a, b) => (a.detectorId < b.detectorId ? -1 : a.detectorId > b.detectorId ? 1 : 0));
  unobserved.sort((a, b) => (a.detectorId < b.detectorId ? -1 : a.detectorId > b.detectorId ? 1 : 0));

  checkDecisionAgreement(id, decision, blockers, observations);
  checkShortCircuitCoherence(id, decision, chainOrder, observations);

  return { id, decision, chainOrder, positions, observations, byId, blockers, nonBlocking, unobserved };
}

/**
 * The decision has to be explainable by the observations that accompany it.
 *
 * A block with no observed blocker is the dangerous case: the record asserts
 * an outcome that nothing in it accounts for, and every share computed from
 * it would be divided by zero blockers. Rather than silently skipping such
 * records in the rollup, where their absence would quietly shrink the
 * denominator, they are rejected at the door.
 */
function checkDecisionAgreement(
  id: string,
  decision: Decision,
  blockers: readonly string[],
  observations: readonly Observation[],
): void {
  if (decision === 'block' && blockers.length === 0) {
    const gaps = observations.filter((o) => o.status === 'unobserved').length;
    fail(
      'invalidRecord',
      `Record ${JSON.stringify(id)} has a decision of "block" but no detector in it was observed returning ` +
        `block${gaps > 0 ? `, only ${gaps} unobserved ${gaps === 1 ? 'entry' : 'entries'}` : ''}. Something ` +
        `blocked this input and the record does not say what, so any share computed from it would have to be ` +
        `divided among zero blockers. If the block came from outside the chain, such as a manual rule or a ` +
        `cached earlier verdict, add that source to chainOrder and record its verdict.`,
    );
  }
  if (decision === 'allow') {
    const contradicting = observations.filter((o) => o.status === 'observed' && o.verdict === 'block');
    const first = contradicting[0];
    if (first !== undefined) {
      fail(
        'invalidRecord',
        `Record ${JSON.stringify(id)} has a decision of "allow" while detector ` +
          `${JSON.stringify(first.detectorId)} was observed returning block. Somebody overrode the chain and ` +
          `the record does not say who, which would make the detector look like it fires on traffic that ships ` +
          `anyway. Record the override as its own entry in chainOrder so the rollup can count it.`,
      );
    }
  }
}

/**
 * Short circuit gaps carry a positional claim, and the claim is checkable.
 *
 * "This detector did not run because the chain had already stopped" implies
 * two things: an earlier detector reached the outcome that stopped it, and
 * nothing after the stop ran either. A record that violates either one is
 * mislabelled, and the mislabelling matters because short circuit is the one
 * reason a rollup will tell you to go and fix. Letting a disabled detector
 * wear a short circuit label sends an engineer to reorder a chain that was
 * never the problem.
 */
function checkShortCircuitCoherence(
  id: string,
  decision: Decision,
  chainOrder: readonly string[],
  observations: readonly Observation[],
): void {
  let firstStop = -1;
  for (let i = 0; i < observations.length; i += 1) {
    const observation = observations[i];
    if (observation !== undefined && observation.status === 'unobserved' && observation.reason === 'short-circuit') {
      firstStop = i;
      break;
    }
  }
  if (firstStop === -1) return;

  for (let i = firstStop + 1; i < observations.length; i += 1) {
    const later = observations[i];
    if (later !== undefined && later.status === 'observed') {
      fail(
        'invalidRecord',
        `Record ${JSON.stringify(id)} marks detector ${JSON.stringify(chainOrder[firstStop])} at position ` +
          `${firstStop} as short circuited, yet detector ${JSON.stringify(later.detectorId)} at position ${i} ` +
          `has an observed verdict. A chain that has stopped stays stopped, so a later detector cannot have ` +
          `run. Either the earlier gap has a different reason, such as "disabled", or the two detectors are ` +
          `listed in the wrong order in chainOrder.`,
      );
    }
  }

  const decisive = observations
    .slice(0, firstStop)
    .some((o) => o.status === 'observed' && o.verdict === decision);
  if (!decisive) {
    fail(
      'invalidRecord',
      `Record ${JSON.stringify(id)} marks detector ${JSON.stringify(chainOrder[firstStop])} as short circuited, ` +
        `but no detector before it was observed returning ${JSON.stringify(decision)}, so the record does not ` +
        `say what stopped the chain. A short circuit gap is the one gap a rollup will ask you to close by ` +
        `reordering, and it can only make that request when the stopping verdict is on the record. If the chain ` +
        `stopped for a budget or an outage, use "budget-exhausted" or "error".`,
    );
  }
}

/** Validate a record and hand back the same shape, typed. */
export function validateRecord(input: unknown): DecisionRecord {
  const normalized = normalizeRecord(input);
  return {
    id: normalized.id,
    decision: normalized.decision,
    chainOrder: normalized.chainOrder,
    observations: normalized.observations,
  };
}

/** Validate a batch, naming the offending index so a bad line can be found. */
export function normalizeAll(records: unknown): readonly NormalizedRecord[] {
  if (!Array.isArray(records)) {
    fail(
      'invalidOptions',
      `Expected an array of decision records but received ${typeof records}. Every aggregate in this module is ` +
        `computed over a batch, because a share is only meaningful against a denominator.`,
    );
  }
  const seen = new Map<string, number>();
  return records.map((record, index) => {
    let normalized: NormalizedRecord;
    try {
      normalized = normalizeRecord(record);
    } catch (error) {
      if (error instanceof BlameError) {
        throw new BlameError(`Record at index ${index} was rejected. ${error.message}`, error.code);
      }
      throw error;
    }
    // Duplicate ids double count in every ratio while leaving each individual
    // record valid, so the batch looks fine and the percentages do not. This
    // usually means two exports of an overlapping time window were joined.
    const earlier = seen.get(normalized.id);
    if (earlier !== undefined) {
      fail(
        'invalidRecord',
        `Record id ${JSON.stringify(normalized.id)} appears at both index ${earlier} and index ${index}. Every ` +
          `share in this module is a count over records, so a repeated id is counted twice and inflates ` +
          `whichever detector that record blames. Deduplicate the batch, or give the two runs distinct ids if ` +
          `the same input really was judged twice.`,
      );
    }
    seen.set(normalized.id, index);
    return normalized;
  });
}
