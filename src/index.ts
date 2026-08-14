/**
 * verdict-blame
 *
 * A decision record says which detector was decisive, which ones merely
 * concurred, and which ones never produced a verdict at all. The last group
 * is the one everybody drops, and dropping it is what makes a block reason a
 * function of chain position rather than of the input.
 *
 * The rule the whole package follows: attribution never reads chain order.
 * `chainOrder` is carried on the record so that the order dependent number
 * can be recomputed on purpose, next to the order independent one, and the
 * difference between the two can be put in front of whoever is about to make
 * a staffing decision from it.
 */

export {
  BlameError,
  isUnobservedReason,
  isVerdict,
  type BlameErrorCode,
  type Decision,
  type DecisionRecord,
  type Observation,
  type ObservedRun,
  type UnobservedReason,
  type UnobservedRun,
  type Verdict,
} from './types.js';

export { normalizeAll, normalizeRecord, validateRecord, type NormalizedRecord } from './validate.js';

export { attribute, firstBlockerUnder, type AttributionKind, type Blame, type ShareBound } from './attribute.js';

export {
  orderSensitivity,
  rankByShare,
  redundancy,
  removalImpact,
  rollup,
  topBlockReason,
  type CandidateOrder,
  type DetectorRollup,
  type OrderAttribution,
  type OrderSensitivityOptions,
  type OrderSensitivityReport,
  type RedundancyReport,
  type RemovalImpact,
  type Rollup,
} from './rollup.js';

export { runChain, type Detector, type RunChainOptions } from './chain.js';
