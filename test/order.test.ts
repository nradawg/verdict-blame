import { describe, expect, it } from 'vitest';
import { BlameError, firstBlockerUnder, orderSensitivity, rollup } from '../src/index.js';
import { CHAIN, fullyObservedBatch, rec, repeat, shortCircuitedBatch } from './fixtures.js';

const chain = [...CHAIN];
const keywordFirst = { name: 'keyword-first', order: ['keyword', 'url-reputation', 'pii'] };
const urlFirst = { name: 'url-first', order: ['url-reputation', 'keyword', 'pii'] };

function share(report: { orders: readonly { name: string; share: ReadonlyMap<string, number> }[] }, orderName: string, detectorId: string): number {
  const order = report.orders.find((o) => o.name === orderName);
  if (order === undefined) throw new Error(`no order named ${orderName}`);
  return order.share.get(detectorId) ?? 0;
}

describe('firstBlockerUnder', () => {
  it('reports a different detector for the same record under a different order', () => {
    const record = rec('r', chain, { keyword: 'block', 'url-reputation': 'block', pii: 'allow' });
    expect(firstBlockerUnder(record, keywordFirst.order)).toBe('keyword');
    expect(firstBlockerUnder(record, urlFirst.order)).toBe('url-reputation');
  });

  it('refuses when a detector that would have run first never produced a verdict', () => {
    const record = rec('r', chain, {
      keyword: 'block',
      'url-reputation': 'short-circuit',
      pii: 'short-circuit',
    });
    expect(firstBlockerUnder(record, keywordFirst.order)).toBe('keyword');
    try {
      firstBlockerUnder(record, urlFirst.order);
      throw new Error('expected a refusal');
    } catch (error) {
      expect(error).toBeInstanceOf(BlameError);
      expect((error as BlameError).code).toBe('unobservable');
      expect((error as BlameError).message).toContain('url-reputation (short-circuit)');
    }
  });

  it('refuses on an allow, because an allow has no block reason', () => {
    const record = rec('r', chain, { keyword: 'allow', 'url-reputation': 'allow', pii: 'allow' });
    expect(() => firstBlockerUnder(record, keywordFirst.order)).toThrow(/no first blocker/);
  });

  it('refuses an order that repeats a detector', () => {
    const record = rec('r', chain, { keyword: 'block', 'url-reputation': 'allow', pii: 'allow' });
    expect(() => firstBlockerUnder(record, ['keyword', 'keyword', 'url-reputation', 'pii'])).toThrow(
      /more than once/,
    );
  });

  it('refuses an order naming a detector the record never ran', () => {
    const record = rec('r', chain, { keyword: 'block', 'url-reputation': 'allow', pii: 'allow' });
    expect(() => firstBlockerUnder(record, ['keyword', 'url-reputation', 'pii', 'ghost'])).toThrow(
      /different denominators/,
    );
  });

  it('refuses an order that leaves a detector out, since removal is a different question', () => {
    const record = rec('r', chain, { keyword: 'block', 'url-reputation': 'allow', pii: 'allow' });
    expect(() => firstBlockerUnder(record, ['keyword', 'url-reputation'])).toThrow(/removalImpact/);
  });
});

describe('orderSensitivity', () => {
  it('shows the block reason moving 60 points while not one verdict changes', () => {
    const report = orderSensitivity(fullyObservedBatch(), [keywordFirst, urlFirst]);
    expect(report.comparedRecords).toBe(100);
    expect(report.excludedRecords).toBe(0);

    // Naive first blocker attribution, same traffic, two orders.
    expect(share(report, 'keyword-first', 'keyword')).toBeCloseTo(0.8);
    expect(share(report, 'keyword-first', 'url-reputation')).toBeCloseTo(0.2);
    expect(share(report, 'url-first', 'keyword')).toBeCloseTo(0.2);
    expect(share(report, 'url-first', 'url-reputation')).toBeCloseTo(0.8);

    expect(report.maxSwing).toBeCloseTo(0.6);
    expect(report.swing.get('pii')).toBe(0);
  });

  it('reports an order independent share that no reordering can move', () => {
    const report = orderSensitivity(fullyObservedBatch(), [keywordFirst, urlFirst]);
    const keyword = report.stable.get('keyword');
    const url = report.stable.get('url-reputation');
    // 60 shared blocks at half credit plus 20 sole blocks at full credit.
    expect(keyword?.lower).toBeCloseTo(0.5);
    expect(keyword?.upper).toBeCloseTo(0.5);
    expect(url?.lower).toBeCloseTo(0.5);
    expect(url?.upper).toBeCloseTo(0.5);
  });

  it('is the number the naive implementation gets wrong, stated in the explanation', () => {
    const report = orderSensitivity(fullyObservedBatch(), [keywordFirst, urlFirst]);
    expect(report.explain).toContain('60.0 percent');
    expect(report.explain).toContain('without a single verdict changing');
  });

  it('finds no swing at all on fixtures that trip exactly one detector each', () => {
    // This is the test suite everybody already has, and it is exactly the
    // case where chain order cannot matter. Passing it proves nothing.
    const records = [
      ...repeat('kw', 10, chain, { keyword: 'block', 'url-reputation': 'allow', pii: 'allow' }),
      ...repeat('url', 10, chain, { keyword: 'allow', 'url-reputation': 'block', pii: 'allow' }),
      ...repeat('pii', 10, chain, { keyword: 'allow', 'url-reputation': 'allow', pii: 'block' }),
    ];
    const report = orderSensitivity(records, [keywordFirst, urlFirst]);
    expect(report.maxSwing).toBe(0);
    expect(report.maxSwingDetector).toBeNull();
    expect(report.explain).toContain('order cannot matter');
  });

  it('refuses by default to recompute attribution over a short circuited log', () => {
    try {
      orderSensitivity(shortCircuitedBatch(), [keywordFirst, urlFirst]);
      throw new Error('expected a refusal');
    } catch (error) {
      expect(error).toBeInstanceOf(BlameError);
      expect((error as BlameError).code).toBe('unobservable');
      expect((error as BlameError).message).toContain('onUnobservable');
    }
  });

  it('excludes what it cannot attribute and says how much it dropped', () => {
    const records = [...fullyObservedBatch(), ...shortCircuitedBatch()];
    const report = orderSensitivity(records, [keywordFirst, urlFirst], { onUnobservable: 'exclude' });
    // The 80 keyword-stopped records cannot be attributed under url-first.
    expect(report.excludedRecords).toBe(80);
    expect(report.comparedRecords).toBe(120);
    expect(report.excludedExamples).toHaveLength(5);
  });

  it('refuses when every record had to be excluded', () => {
    const records = repeat('kwstop', 10, chain, {
      keyword: 'block',
      'url-reputation': 'short-circuit',
      pii: 'short-circuit',
    });
    expect(() => orderSensitivity(records, [keywordFirst, urlFirst], { onUnobservable: 'exclude' })).toThrow(
      /cannot be recomputed under any proposed order/,
    );
  });

  it('refuses a comparison against fewer than two orders', () => {
    expect(() => orderSensitivity(fullyObservedBatch(), [keywordFirst])).toThrow(/at least two chain orders/);
  });

  it('refuses two candidate orders sharing a name', () => {
    expect(() =>
      orderSensitivity(fullyObservedBatch(), [keywordFirst, { name: 'keyword-first', order: urlFirst.order }]),
    ).toThrow(/both named/);
  });

  it('refuses an unnamed candidate order', () => {
    expect(() => orderSensitivity(fullyObservedBatch(), [keywordFirst, { name: '', order: urlFirst.order }])).toThrow(
      /non empty name/,
    );
  });

  it('refuses to mix records from two different chain configurations', () => {
    const records = [
      ...fullyObservedBatch(),
      rec('newer', ['keyword', 'url-reputation', 'pii', 'ml-classifier'], {
        keyword: 'block',
        'url-reputation': 'allow',
        pii: 'allow',
        'ml-classifier': 'allow',
      }),
    ];
    expect(() => orderSensitivity(records, [keywordFirst, urlFirst])).toThrow(/Split the batch/);
  });

  it('refuses a batch with no blocks in it', () => {
    const records = repeat('clean', 5, chain, { keyword: 'allow', 'url-reputation': 'allow', pii: 'allow' });
    expect(() => orderSensitivity(records, [keywordFirst, urlFirst])).toThrow(/no attribution to be sensitive to/);
  });

  it('refuses an onUnobservable setting it does not recognise', () => {
    expect(() =>
      orderSensitivity(fullyObservedBatch(), [keywordFirst, urlFirst], {
        onUnobservable: 'ignore' as 'throw',
      }),
    ).toThrow(/only settings are/);
  });

  it('agrees with rollup on the order independent share for the same batch', () => {
    const records = fullyObservedBatch();
    const report = orderSensitivity(records, [keywordFirst, urlFirst]);
    const aggregate = rollup(records);
    const row = aggregate.detectors.find((d) => d.detectorId === 'keyword');
    expect(row?.share.lower).toBeCloseTo(report.stable.get('keyword')?.lower ?? -1);
    expect(row?.share.upper).toBeCloseTo(report.stable.get('keyword')?.upper ?? -1);
  });
});
