/**
 * The vocabulary a decision record is written in.
 *
 * The important design decision lives in `Observation`: a detector that did
 * not run is not the same thing as a detector that ran and had nothing to
 * say, and the two cannot share a representation. Most pipelines store a
 * per detector boolean, which forces "did not run" to be encoded as false,
 * and from then on every audit reads a skipped detector as a detector that
 * cleared the input. That single conflation is what makes redundancy audits
 * propose deleting a detector on the strength of evidence that was never
 * collected.
 */

/**
 * What one detector concluded about one input.
 *
 * `abstain` is deliberately distinct from `allow`. A url reputation detector
 * looking at an input containing no urls has not cleared it, it has declined
 * to have an opinion, and counting that as a clean pass inflates the
 * detector's apparent coverage.
 */
export type Verdict = 'block' | 'allow' | 'abstain';

/**
 * Why a detector's verdict on this input is unknown.
 *
 * Every one of these means the same thing for attribution purposes: this
 * detector might have blocked and we will never know. They are kept apart
 * because the fix differs. A `short-circuit` gap is a choice about chain
 * evaluation that a rollup can ask you to reverse, while an `error` gap is
 * an outage that no amount of re-running the chain will close.
 */
export type UnobservedReason = 'short-circuit' | 'disabled' | 'budget-exhausted' | 'error';

export interface ObservedRun {
  readonly detectorId: string;
  readonly status: 'observed';
  readonly verdict: Verdict;
  readonly latencyMs?: number;
}

export interface UnobservedRun {
  readonly detectorId: string;
  readonly status: 'unobserved';
  readonly reason: UnobservedReason;
  /** Free text for humans, such as the error message that caused the gap. */
  readonly detail?: string;
  readonly latencyMs?: number;
}

export type Observation = ObservedRun | UnobservedRun;

export type Decision = 'block' | 'allow';

/**
 * One input, one pass through the chain, every detector accounted for.
 *
 * `chainOrder` is stored even though attribution never consults it, because
 * the whole point of this module is to let you compare an order dependent
 * attribution against an order independent one. Without the order on the
 * record you cannot compute the first thing the naive pipeline reported, so
 * you cannot show anybody how far off it was.
 */
export interface DecisionRecord {
  /** Identifies the input, not the detector. Used in error messages. */
  readonly id: string;
  readonly decision: Decision;
  /** Detector ids in the order the chain arranged them. */
  readonly chainOrder: readonly string[];
  /** Exactly one entry per id in `chainOrder`, in any order. */
  readonly observations: readonly Observation[];
}

export type BlameErrorCode =
  | 'invalidRecord'
  | 'invalidChain'
  | 'invalidOptions'
  | 'unknownDetector'
  | 'emptyWindow'
  | 'detectorContract'
  | 'unobservable'
  | 'indeterminateRanking';

export class BlameError extends Error {
  constructor(
    message: string,
    readonly code: BlameErrorCode,
  ) {
    super(message);
    this.name = 'BlameError';
  }
}

/** True when the value is one of the three verdicts. */
export function isVerdict(value: unknown): value is Verdict {
  return value === 'block' || value === 'allow' || value === 'abstain';
}

/** True when the value is one of the four unobserved reasons. */
export function isUnobservedReason(value: unknown): value is UnobservedReason {
  return (
    value === 'short-circuit' ||
    value === 'disabled' ||
    value === 'budget-exhausted' ||
    value === 'error'
  );
}
