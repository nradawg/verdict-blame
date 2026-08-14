import { describe, expect, it } from 'vitest';
import { attribute, rollup, type ShareBound } from '../src/index.js';
import { CHAIN, fullyObservedBatch, rec } from './fixtures.js';

const chain = [...CHAIN];

function bound(blame: { share: ReadonlyMap<string, ShareBound> }, detectorId: string): ShareBound {
  const found = blame.share.get(detectorId);
  if (found === undefined) throw new Error(`no share for ${detectorId}`);
  return found;
}

describe('attribute', () => {
  it('names a decisive detector only when it was the only blocker and nothing was skipped', () => {
    const blame = attribute(rec('r', chain, { keyword: 'block', 'url-reputation': 'allow', pii: 'allow' }));
    expect(blame.kind).toBe('sole');
    expect(blame.decisive).toBe('keyword');
    expect(blame.concurring).toEqual([]);
    expect(blame.certain).toBe(true);
  });

  it('refuses to name anyone when two detectors both blocked', () => {
    const blame = attribute(rec('r', chain, { keyword: 'block', 'url-reputation': 'block', pii: 'allow' }));
    expect(blame.kind).toBe('overdetermined');
    expect(blame.decisive).toBeNull();
    expect(blame.concurring).toEqual(['keyword', 'url-reputation']);
    expect(blame.explain).toContain('no single one of them was necessary');
  });

  it('refuses to name anyone when the only observed blocker had company that never ran', () => {
    const blame = attribute(
      rec('r', chain, { keyword: 'block', 'url-reputation': 'short-circuit', pii: 'short-circuit' }),
    );
    expect(blame.kind).toBe('undetermined');
    expect(blame.decisive).toBeNull();
    expect(blame.blockers).toEqual(['keyword']);
    expect(blame.certain).toBe(false);
    expect(blame.explain).toContain('is unknown');
  });

  it('stays overdetermined even with gaps, because extra blockers cannot restore necessity', () => {
    const blame = attribute(
      rec('r', chain, { keyword: 'block', 'url-reputation': 'block', pii: 'short-circuit' }),
    );
    expect(blame.kind).toBe('overdetermined');
  });

  it('collapses the share interval to a point when the chain was fully evaluated', () => {
    const blame = attribute(rec('r', chain, { keyword: 'block', 'url-reputation': 'block', pii: 'allow' }));
    const keyword = bound(blame, 'keyword');
    expect(keyword.lower).toBeCloseTo(0.5);
    expect(keyword.upper).toBeCloseTo(0.5);
    expect(keyword.observedOnly).toBeCloseTo(0.5);
    expect(bound(blame, 'pii')).toEqual({ lower: 0, upper: 0, observedOnly: 0 });
  });

  it('widens the interval of an observed blocker by exactly the number of gaps', () => {
    const blame = attribute(
      rec('r', chain, { keyword: 'block', 'url-reputation': 'short-circuit', pii: 'short-circuit' }),
    );
    const keyword = bound(blame, 'keyword');
    // One blocker, two gaps: at worst three blockers share the credit.
    expect(keyword.lower).toBeCloseTo(1 / 3);
    expect(keyword.upper).toBeCloseTo(1);
    expect(keyword.observedOnly).toBeCloseTo(1);
  });

  it('gives a skipped detector a floor of zero and a ceiling it could have reached', () => {
    const blame = attribute(
      rec('r', chain, { keyword: 'block', 'url-reputation': 'short-circuit', pii: 'short-circuit' }),
    );
    const url = bound(blame, 'url-reputation');
    expect(url.lower).toBe(0);
    expect(url.upper).toBeCloseTo(0.5);
    expect(url.observedOnly).toBe(0);
  });

  it('separates an allow that was checked from an allow that merely was not stopped', () => {
    const checked = attribute(rec('r', chain, { keyword: 'allow', 'url-reputation': 'allow', pii: 'allow' }));
    expect(checked.kind).toBe('clean');
    const unchecked = attribute(rec('r', chain, { keyword: 'allow', 'url-reputation': 'error', pii: 'allow' }));
    expect(unchecked.kind).toBe('unverified');
    expect(unchecked.explain).toContain('it only failed to stop it');
  });

  it('treats an abstain as neither a block nor a clearance', () => {
    const blame = attribute(rec('r', chain, { keyword: 'block', 'url-reputation': 'abstain', pii: 'allow' }));
    expect(blame.kind).toBe('sole');
    expect(blame.nonBlocking).toEqual(['pii', 'url-reputation']);
    expect(bound(blame, 'url-reputation').upper).toBe(0);
  });

  it('gives an allow decision no share to hand out', () => {
    const blame = attribute(rec('r', chain, { keyword: 'allow', 'url-reputation': 'abstain', pii: 'allow' }));
    for (const detectorId of chain) expect(bound(blame, detectorId).upper).toBe(0);
  });

  it('returns the same answer whatever order the chain was arranged in', () => {
    const forward = rec('r', ['keyword', 'url-reputation', 'pii'], {
      keyword: 'block',
      'url-reputation': 'block',
      pii: 'allow',
    });
    const reversed = rec('r', ['pii', 'url-reputation', 'keyword'], {
      keyword: 'block',
      'url-reputation': 'block',
      pii: 'allow',
    });
    const a = attribute(forward);
    const b = attribute(reversed);
    expect(a.kind).toBe(b.kind);
    expect(a.blockers).toEqual(b.blockers);
    expect(bound(a, 'keyword')).toEqual(bound(b, 'keyword'));
    expect(bound(a, 'url-reputation')).toEqual(bound(b, 'url-reputation'));
  });

  it('keeps the aggregate share identical when the whole batch is reordered', () => {
    const forward = fullyObservedBatch();
    const reversed = forward.map((record) => ({ ...record, chainOrder: [...record.chainOrder].reverse() }));
    const a = rollup(forward);
    const b = rollup(reversed);
    for (const detectorId of chain) {
      const rowA = a.detectors.find((d) => d.detectorId === detectorId);
      const rowB = b.detectors.find((d) => d.detectorId === detectorId);
      expect(rowA?.share).toEqual(rowB?.share);
    }
  });

  it('lists the reason for each gap in the explanation', () => {
    const blame = attribute(
      rec('r', chain, { keyword: 'block', 'url-reputation': 'error', pii: 'budget-exhausted' }),
    );
    expect(blame.explain).toContain('url-reputation: error');
    expect(blame.explain).toContain('pii: budget-exhausted');
  });

  it('accepts an already normalized record without revalidating it', () => {
    const record = rec('r', chain, { keyword: 'block', 'url-reputation': 'allow', pii: 'allow' });
    const once = attribute(record);
    const twice = attribute(record);
    expect(twice.explain).toBe(once.explain);
  });

  it('validates a raw record on the way in', () => {
    expect(() => attribute({ id: 'r', decision: 'block', chainOrder: ['a'], observations: [] })).toThrow(
      /no observation for detector/,
    );
  });
});
