import { BlameError, isVerdict, type Decision, type DecisionRecord, type Observation, type Verdict } from './types.js';
import { validateRecord } from './validate.js';

export interface Detector<TInput> {
  readonly id: string;
  readonly run: (input: TInput) => Verdict | Promise<Verdict>;
  /**
   * Set false to leave the detector in the chain without running it. The
   * point of the flag is that the detector still appears in chainOrder and
   * still produces an observation, so a rollup counts the record against its
   * coverage instead of quietly shrinking its denominator.
   */
  readonly enabled?: boolean;
}

export interface RunChainOptions {
  /** Identifies the input being judged. Ends up on the record and in errors. */
  readonly id: string;
  /**
   * Stop the chain at the first block. Defaults to true because that is what
   * production chains do, and a module about short circuit damage that could
   * not reproduce a short circuit would be arguing with a straw man.
   */
  readonly shortCircuit?: boolean;
  /** Wall clock budget for the whole chain. Detectors past it are recorded as skipped. */
  readonly budgetMs?: number;
  /** Injectable clock, in milliseconds. Defaults to Date.now. */
  readonly clock?: () => number;
  /**
   * What to do when a detector throws. The default records the failure as an
   * unobserved run with reason "error", which is the honest outcome: the
   * detector had no opinion and the record says so. Choosing "throw" is for
   * callers who would rather fail the request than ship a partly evaluated
   * verdict.
   */
  readonly onDetectorError?: 'record' | 'throw';
}

/**
 * Run a detector chain and write down everything, including what did not run.
 *
 * The reason this lives in the same package as the analysis is that the two
 * halves have to agree on one thing: a detector that never produced a verdict
 * gets an entry, not an omission. A chain runner that returns only the
 * verdicts it collected forces every consumer downstream to reconstruct the
 * roster, and the reconstruction is where "did not run" turns into "did not
 * object".
 */
export async function runChain<TInput>(
  input: TInput,
  detectors: readonly Detector<TInput>[],
  options: RunChainOptions,
): Promise<DecisionRecord> {
  const chainOrder = assertDetectors(detectors);
  const id = assertRunId(options.id);
  const shortCircuit = options.shortCircuit ?? true;
  const clock = options.clock ?? Date.now;
  const onDetectorError = options.onDetectorError ?? 'record';
  if (onDetectorError !== 'record' && onDetectorError !== 'throw') {
    throw new BlameError(
      `onDetectorError was ${JSON.stringify(onDetectorError)}, and the only settings are "record" and "throw". ` +
        `Recording keeps the failure visible as a gap in the record, throwing surfaces it to the caller.`,
      'invalidOptions',
    );
  }
  const budgetMs = options.budgetMs;
  if (budgetMs !== undefined && (typeof budgetMs !== 'number' || !Number.isFinite(budgetMs) || budgetMs <= 0)) {
    throw new BlameError(
      `budgetMs was ${JSON.stringify(budgetMs)}, which is not a positive finite number of milliseconds. A ` +
        `budget of zero or NaN would skip the entire chain and produce a record in which nothing was measured, ` +
        `so it is refused rather than honoured. Omit budgetMs to run the chain untimed.`,
      'invalidOptions',
    );
  }

  const started = clock();
  const observations: Observation[] = [];
  let stopped = false;
  let outOfBudget = false;
  let sawBlock = false;

  for (const detector of detectors) {
    if (stopped) {
      // Everything after a stop is recorded as short circuited regardless of
      // its enabled flag. Reporting a detector as "disabled" when the chain
      // had already stopped would send somebody to flip a flag that would
      // have changed nothing, when the actual cause is the ordering.
      observations.push({ detectorId: detector.id, status: 'unobserved', reason: 'short-circuit' });
      continue;
    }
    if (outOfBudget) {
      observations.push({ detectorId: detector.id, status: 'unobserved', reason: 'budget-exhausted' });
      continue;
    }
    if (budgetMs !== undefined && clock() - started >= budgetMs) {
      outOfBudget = true;
      observations.push({ detectorId: detector.id, status: 'unobserved', reason: 'budget-exhausted' });
      continue;
    }
    if (detector.enabled === false) {
      observations.push({ detectorId: detector.id, status: 'unobserved', reason: 'disabled' });
      continue;
    }

    const begin = clock();
    let verdict: Verdict;
    try {
      verdict = await detector.run(input);
    } catch (error) {
      if (onDetectorError === 'throw') throw error;
      const detail = error instanceof Error ? error.message : String(error);
      observations.push({
        detectorId: detector.id,
        status: 'unobserved',
        reason: 'error',
        detail,
        latencyMs: Math.max(0, clock() - begin),
      });
      continue;
    }
    if (!isVerdict(verdict)) {
      throw new BlameError(
        `Detector ${JSON.stringify(detector.id)} returned ${JSON.stringify(verdict)} while judging input ` +
          `${JSON.stringify(id)}, and a detector has to return "block", "allow" or "abstain". A truthy or ` +
          `falsy value cannot be recorded, because a boolean false is ambiguous between "this input is clean" ` +
          `and "this detector had nothing to say", and that ambiguity is what this package exists to remove.`,
        'detectorContract',
      );
    }

    observations.push({
      detectorId: detector.id,
      status: 'observed',
      verdict,
      latencyMs: Math.max(0, clock() - begin),
    });
    if (verdict === 'block') {
      sawBlock = true;
      if (shortCircuit) stopped = true;
    }
  }

  const decision: Decision = sawBlock ? 'block' : 'allow';
  const record: DecisionRecord = { id, decision, chainOrder, observations };

  // Validating our own output. Every branch above is meant to produce a
  // coherent record, so a rejection here is a bug in this function, and it is
  // far cheaper to find it now than to find it in a rollup that has already
  // been presented to somebody.
  return validateRecord(record);
}

function assertRunId(id: unknown): string {
  if (typeof id !== 'string' || id.length === 0) {
    throw new BlameError(
      `runChain needs a non empty string id for the input it is judging, and received ${JSON.stringify(id)}. ` +
        `The id is the only handle an audit has for going back and looking at a specific decision, so it is ` +
        `required rather than generated: a generated id would not join to anything in your request log.`,
      'invalidOptions',
    );
  }
  return id;
}

function assertDetectors<TInput>(detectors: readonly Detector<TInput>[]): readonly string[] {
  if (!Array.isArray(detectors) || detectors.length === 0) {
    throw new BlameError(
      `runChain needs at least one detector. An empty chain produces a record that allows everything and blames ` +
        `nobody, which is indistinguishable from a chain whose detectors all cleared the input, and those two ` +
        `situations call for very different responses.`,
      'invalidChain',
    );
  }
  const seen = new Set<string>();
  const chainOrder: string[] = [];
  for (let i = 0; i < detectors.length; i += 1) {
    const detector = detectors[i];
    if (detector === undefined || typeof detector !== 'object') {
      throw new BlameError(
        `The detector at position ${i} is not an object with an id and a run function.`,
        'detectorContract',
      );
    }
    if (typeof detector.id !== 'string' || detector.id.length === 0) {
      throw new BlameError(
        `The detector at position ${i} has an id of ${JSON.stringify(detector.id)} rather than a non empty ` +
          `string. Detector ids are the join key between a record, a rollup and a removal decision, so an ` +
          `unnamed detector cannot be audited later.`,
        'detectorContract',
      );
    }
    if (typeof detector.run !== 'function') {
      throw new BlameError(
        `Detector ${JSON.stringify(detector.id)} has no run function. A detector is an id plus a function from ` +
          `the input to a verdict, and it may return a promise.`,
        'detectorContract',
      );
    }
    if (seen.has(detector.id)) {
      throw new BlameError(
        `Detector id ${JSON.stringify(detector.id)} appears twice in the chain. Two stages sharing an id would ` +
          `merge into one row in every rollup, so their block counts would be added together and their ` +
          `coverage averaged, and neither number would describe anything real. Give the second stage its own id.`,
        'detectorContract',
      );
    }
    seen.add(detector.id);
    chainOrder.push(detector.id);
  }
  return chainOrder;
}
