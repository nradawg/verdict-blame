# verdict-blame

A decision record that names the decisive detector, the ones that merely concurred, and the ones that never ran at all.

```ts
import { attribute, rollup, topBlockReason, removalImpact } from 'verdict-blame';

const blame = attribute({
  id: 'req-8814',
  decision: 'block',
  chainOrder: ['keyword', 'url-reputation', 'pii'],
  observations: [
    { detectorId: 'keyword', status: 'observed', verdict: 'block', latencyMs: 0.2 },
    { detectorId: 'url-reputation', status: 'unobserved', reason: 'short-circuit' },
    { detectorId: 'pii', status: 'unobserved', reason: 'short-circuit' },
  ],
});

blame.kind;      // 'undetermined'
blame.decisive;  // null
blame.explain;
// "Input req-8814 was blocked by keyword, but 2 detectors never ran
//  (pii: short-circuit; url-reputation: short-circuit), so whether keyword
//  was the only thing standing in the way is unknown."
```

There is no `reason: 'keyword'` field, because on that record there is no honest way to produce one.

## The first detector that says block is not the cause of the block

A guardrail chain is a list, it runs in order, and it stops at the first block. So the obvious block reason is the first detector that returned block, and every pipeline writes it down that way.

Consider a chain of a keyword matcher at 0.2ms, a PII scanner, and a URL reputation lookup at 14ms. Run a day of traffic through it and 62 percent of blocks come back attributed to `keyword`. Next quarter somebody moves the keyword matcher to position three to shave the common case, replays the same traffic, and now 62 percent of blocks are attributed to `url-reputation`. Same inputs, same detectors, same verdicts, and the number that decides which team gets headcount has inverted.

This is not hypothetical arithmetic. It is a test in this repo:

```ts
const report = orderSensitivity(records, [
  { name: 'keyword-first', order: ['keyword', 'url-reputation', 'pii'] },
  { name: 'url-first',     order: ['url-reputation', 'keyword', 'pii'] },
]);

report.orders[0].share.get('keyword');        // 0.8
report.orders[1].share.get('keyword');        // 0.2
report.maxSwing;                              // 0.6
report.stable.get('keyword');                 // { lower: 0.5, upper: 0.5, ... }
```

Sixty of those hundred blocks had two detectors blocking. First blocker attribution hands 100 percent of each to whichever one the list happened to reach first, so the chart is measuring position. `attribute()` never reads `chainOrder`. It reads which detectors returned block, and that set does not move when you reorder the list.

## Two blockers means neither one is the cause

Once the position dependence is gone the next question is what to do with a block that two detectors both caught, and the intuitive answer is wrong.

In a chain that blocks when any detector blocks, a detector is a but for cause of the block only if it is the **only** blocker. With two blockers, removing either one changes nothing: the input still gets blocked. Neither is necessary, so neither can carry the blame, and picking one anyway is how a chart acquires a winner that the data does not support.

So `attribute()` returns a kind, not a name:

| kind | when | `decisive` |
| --- | --- | --- |
| `sole` | one blocker, every other detector returned a verdict | the blocker |
| `overdetermined` | two or more blockers | `null` |
| `undetermined` | one observed blocker, at least one detector never ran | `null` |
| `clean` | allowed, every detector returned a verdict | `null` |
| `unverified` | allowed, but something never ran | `null` |

`overdetermined` is final even on an incomplete record, because adding blockers to a set of two or more leaves every member unnecessary. `undetermined` is the case the industry does not have a name for, and it is the common one.

## The sole blocker set that short circuiting already emptied

The second failure is quieter and it costs more.

An audit proposes deleting `url-reputation` on the grounds that `keyword` already catches that traffic. The evidence is the attributed reason column: `url-reputation` almost never appears in it. But `keyword` sits first and stops the chain, so on every one of those records `url-reputation` never ran. The column is not evidence that it would have allowed. It is evidence that nobody asked it.

`redundancy()` reads the observations instead of the reason, and refuses:

```ts
redundancy(records, 'keyword', 'url-reputation');
// verdict: 'unknown'
// unknown: 80
// "On 80 of the 80 blocks where keyword fired, url-reputation never ran, so
//  whether it would have caught them is unrecorded. Short circuit evaluation
//  removes exactly this evidence, and no amount of re reading the same log
//  will recover it."
```

`removalImpact()` asks the counterfactual directly. A block survives the removal of a detector whenever some other detector also blocked it, so a detector is load bearing only on records where it was the only blocker. Those records are counted twice, once for what is proven and once for what is merely possible:

```ts
removalImpact(shortCircuitedLog, 'keyword');
// verdict: 'unknown', provenSoleBlocks: 0, possibleSoleBlocks: 80
```

Zero proven and eighty possible is the honest reading of a short circuited log. A pipeline that stores one boolean per detector reports eighty sole blocks and calls the question settled.

## Shares are intervals, and that is the point

Splitting a block evenly across its blockers is not an arbitrary convention: for a chain that blocks if any detector blocks, an even split is the Shapley value of that game. But it is conditional on an assumption nobody says out loud, which is that every detector that did not run would have allowed.

Each detector therefore gets three numbers per decision. `observedOnly` is the even split over the detectors seen blocking, which is the number everyone else reports. `lower` assumes every gap would have blocked, which maximally dilutes an observed blocker. `upper` assumes every gap would have allowed. With no gaps the three coincide and the interval collapses to a point.

Ranking then becomes a partial order. One detector outranks another only when its floor is above the other's ceiling:

```ts
topBlockReason(rollup(shortCircuitedLog));
// BlameError: No single top block reason is established: keyword between 26.7
// percent and 80.0 percent, url-reputation between 10.0 percent and 60.0
// percent, pii between 0.0 percent and 50.0 percent. These ranges overlap, so
// the ordering between them is a property of which assumption you make about
// the 100 blocks where a detector never ran, not a property of the traffic.
```

The naive reading of that same log is that `keyword` caused 80 percent of blocks, unanimously. `rankByShare()` returns the tiers if you would rather see the overlap than catch the error.

## Refusing to recompute what cannot be recomputed

`firstBlockerUnder(record, order)` reproduces the naive metric on purpose, so the two can be compared. It refuses on any record where a detector positioned before the first blocker never produced a verdict, because that detector might have blocked first and taken the credit. The number there is not uncertain, it is uncomputable.

This is why nobody can honestly replay last quarter's attribution against a proposed reordering: a short circuited log has that shape under every order except the one it was collected with. `orderSensitivity()` throws by default and takes `onUnobservable: 'exclude'`, which drops those records and reports how many it dropped.

## Everything the chain skipped gets an entry

The record format has one rule that the rest of the design rests on: a detector that produced no verdict gets an observation with a reason, not an omission. `normalizeRecord()` rejects a record that leaves a detector out, because every default is wrong. Treating the gap as an allow credits a detector with clearing an input it never saw. Dropping it from the chain hides that coverage was incomplete.

The four reasons are kept apart because the fix differs. A `short-circuit` gap is a choice about chain evaluation that a rollup can ask you to reverse. A `disabled` gap is a flag. An `error` gap is an outage that reordering will not close.

Short circuit gaps also carry a positional claim, and the claim is checkable: nothing after the stop can have run, and something before it must have reached the verdict that stopped the chain. Records that violate either are rejected. Letting a disabled detector wear a short circuit label sends an engineer to reorder a chain that was never the problem.

`runChain()` is included so the records can be produced correctly in the first place. It marks everything after a stop as short circuited regardless of the detector's enabled flag, records a thrown detector as an `error` gap with the message attached, and validates its own output before returning it.

## Why your tests do not catch any of this

Detector fixtures are written to trip exactly one detector, because that is how you assert that a detector works. That is precisely the case where chain order cannot matter, and this repo has the test that proves it:

```ts
it('finds no swing at all on fixtures that trip exactly one detector each', () => {
  const report = orderSensitivity(oneDetectorEach, [keywordFirst, urlFirst]);
  expect(report.maxSwing).toBe(0);
});
```

A suite made entirely of those fixtures passes identically against first blocker attribution and against this module. The disagreement only appears on inputs that trip two detectors, and those are the inputs nobody writes fixtures for.

## Known limitations

**The interval is a bound, not a distribution.** `lower` and `upper` are what you get by assuming every gap blocked or every gap allowed. They are correct extremes and they are not a confidence interval, so do not read the midpoint as an estimate. If you have a prior on how often a skipped detector would have blocked, this module does not take one.

**Bounds get loose fast.** A chain of ten detectors that short circuits at position one gives its blocker a share between one tenth and one, which is true and close to useless. The way out is to evaluate the full chain on a sample of traffic rather than to squeeze the arithmetic. A wide interval is a request for data, not a result.

**Only OR chains.** Necessity here assumes the chain blocks if any detector blocks. A chain that needs two signals to agree, or that weights scores against a threshold, has different counterfactuals and this module will get them wrong. There is no scoring model and no threshold anywhere in it.

**Removal impact is retrospective.** `removalImpact()` says what deleting a detector would have done to the decisions in the batch you passed. It is not a forecast, and it says nothing about traffic the batch does not contain.

**Cross chain comparisons are refused, not reconciled.** `orderSensitivity()` requires one roster across the batch, so a detector deployed mid window means splitting the batch by configuration and comparing each part. `rollup()` does handle mixed rosters, by giving each detector the denominator of the records it was actually configured for.

**No sampling or streaming.** Everything is computed over an in memory array in one pass. A quarter of production traffic will not fit, so aggregate upstream or sample first.

## Test

```bash
npm install
npm test   # 104 tests: attribution kinds, share bounds, order sensitivity, malformed records, chain recording
```

## License

MIT
