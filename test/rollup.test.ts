import { describe, expect, it } from 'vitest';
import {
  BlameError,
  rankByShare,
  redundancy,
  removalImpact,
  rollup,
  topBlockReason,
  type DetectorRollup,
} from '../src/index.js';
import { CHAIN, fullyObservedBatch, rec, repeat, shortCircuitedBatch } from './fixtures.js';

const chain = [...CHAIN];

function row(report: { detectors: readonly DetectorRollup[] }, detectorId: string): DetectorRollup {
  const found = report.detectors.find((d) => d.detectorId === detectorId);
  if (found === undefined) throw new Error(`no row for ${detectorId}`);
  return found;
}

describe('rollup', () => {
  it('counts blocks by how determined their attribution is', () => {
    const report = rollup(fullyObservedBatch());
    expect(report.records).toBe(100);
    expect(report.blocked).toBe(100);
    expect(report.soleBlocks).toBe(40);
    expect(report.overdeterminedBlocks).toBe(60);
    expect(report.undeterminedBlocks).toBe(0);
    expect(report.attributionCoverage).toBe(1);
  });

  it('turns a short circuited log into undetermined blocks rather than confident ones', () => {
    const report = rollup(shortCircuitedBatch());
    expect(report.blocked).toBe(100);
    expect(report.soleBlocks).toBe(0);
    expect(report.undeterminedBlocks).toBe(100);
    expect(report.attributionCoverage).toBe(0);
  });

  it('reports a share interval that is a point only when nothing was skipped', () => {
    const clean = row(rollup(fullyObservedBatch()), 'keyword');
    expect(clean.share.lower).toBeCloseTo(0.5);
    expect(clean.share.upper).toBeCloseTo(0.5);

    const skipped = row(rollup(shortCircuitedBatch()), 'keyword');
    // 80 blocks with two gaps each, 20 blocks where keyword ran and allowed.
    expect(skipped.share.lower).toBeCloseTo((80 * (1 / 3)) / 100);
    expect(skipped.share.upper).toBeCloseTo(80 / 100);
    expect(skipped.share.observedOnly).toBeCloseTo(0.8);
  });

  it('reports coverage so a blind row is visible before its share is read', () => {
    const report = rollup(shortCircuitedBatch());
    expect(row(report, 'keyword').coverage).toBe(1);
    expect(row(report, 'url-reputation').coverage).toBeCloseTo(0.2);
    expect(row(report, 'pii').coverage).toBe(0);
    expect(row(report, 'url-reputation').unobservedByReason['short-circuit']).toBe(80);
  });

  it('gives a detector deployed halfway through the window its own denominator', () => {
    const records = [
      ...repeat('old', 10, ['keyword'], { keyword: 'block' }),
      ...repeat('new', 10, ['keyword', 'ml'], { keyword: 'allow', ml: 'block' }),
    ];
    const report = rollup(records);
    expect(report.chainVariants).toBe(2);
    expect(row(report, 'keyword').blockedRecordsInChain).toBe(20);
    expect(row(report, 'ml').blockedRecordsInChain).toBe(10);
    expect(row(report, 'ml').share.observedOnly).toBe(1);
  });

  it('separates a proven sole blocker from a merely possible one', () => {
    const clean = row(rollup(fullyObservedBatch()), 'keyword');
    expect(clean.soleBlocker).toEqual({ proven: 20, possible: 20 });

    const skipped = row(rollup(shortCircuitedBatch()), 'keyword');
    expect(skipped.soleBlocker).toEqual({ proven: 0, possible: 80 });
  });

  it('refuses an empty batch rather than reporting zeroes', () => {
    expect(() => rollup([])).toThrow(/no denominator/);
  });

  it('refuses a batch with a repeated record id', () => {
    const one = rec('dup', chain, { keyword: 'block', 'url-reputation': 'allow', pii: 'allow' });
    expect(() => rollup([one, one])).toThrow(/counted twice/);
  });
});

describe('rankByShare and topBlockReason', () => {
  it('names a winner when its floor is above every other ceiling', () => {
    const records = [
      ...repeat('kw', 80, chain, { keyword: 'block', 'url-reputation': 'allow', pii: 'allow' }),
      ...repeat('url', 20, chain, { keyword: 'allow', 'url-reputation': 'block', pii: 'allow' }),
    ];
    const report = rollup(records);
    expect(topBlockReason(report).detectorId).toBe('keyword');
    const tiers = rankByShare(report);
    expect(tiers[0]?.map((d) => d.detectorId)).toEqual(['keyword']);
  });

  it('refuses to name a winner when two intervals overlap', () => {
    const report = rollup(fullyObservedBatch());
    try {
      topBlockReason(report);
      throw new Error('expected a refusal');
    } catch (error) {
      expect(error).toBeInstanceOf(BlameError);
      expect((error as BlameError).code).toBe('indeterminateRanking');
      expect((error as BlameError).message).toContain('These ranges overlap');
    }
  });

  it('refuses on a short circuited log where the naive answer looks unanimous', () => {
    const report = rollup(shortCircuitedBatch());
    // The naive reading of this log: keyword caused 80 percent of blocks.
    expect(row(report, 'keyword').share.observedOnly).toBeCloseTo(0.8);
    expect(() => topBlockReason(report)).toThrow(/not a property of the traffic/);
  });

  it('puts detectors that cannot be separated into the same tier', () => {
    const tiers = rankByShare(rollup(fullyObservedBatch()));
    expect(tiers[0]?.map((d) => d.detectorId).sort()).toEqual(['keyword', 'url-reputation']);
    expect(tiers[1]?.map((d) => d.detectorId)).toEqual(['pii']);
  });

  it('refuses a top block reason for a batch with no blocks', () => {
    const report = rollup(repeat('clean', 5, chain, { keyword: 'allow', 'url-reputation': 'allow', pii: 'allow' }));
    expect(() => topBlockReason(report)).toThrow(/no blocks/);
  });
});

describe('redundancy', () => {
  it('reports a detector that catches things the backstop lets through', () => {
    const report = redundancy(fullyObservedBatch(), 'url-reputation', 'keyword');
    expect(report.verdict).toBe('not-redundant');
    expect(report.subjectBlocks).toBe(80);
    expect(report.bothBlocked).toBe(60);
    expect(report.subjectOnly).toBe(20);
    expect(report.unknown).toBe(0);
  });

  it('reports a detector nothing in the batch depended on', () => {
    const records = repeat('both', 10, chain, { keyword: 'block', 'url-reputation': 'block', pii: 'allow' });
    const report = redundancy(records, 'url-reputation', 'keyword');
    expect(report.verdict).toBe('redundant');
    expect(report.explain).toContain('not a guarantee about traffic you have not seen');
  });

  it('refuses to call a detector redundant on evidence short circuiting deleted', () => {
    const report = redundancy(shortCircuitedBatch(), 'keyword', 'url-reputation');
    expect(report.verdict).toBe('unknown');
    expect(report.unknown).toBe(80);
    expect(report.explain).toContain('no amount of re reading the same log will recover it');
  });

  it('distinguishes never blocking from never having run', () => {
    const report = redundancy(shortCircuitedBatch(), 'pii', 'keyword');
    expect(report.subjectBlocks).toBe(0);
    expect(report.verdict).toBe('unknown');
    expect(report.explain).toContain('not the same as it never blocking');
  });

  it('refuses to compare a detector with itself', () => {
    expect(() => redundancy(fullyObservedBatch(), 'keyword', 'keyword')).toThrow(/redundant given itself/);
  });

  it('refuses a detector that is in no record', () => {
    try {
      redundancy(fullyObservedBatch(), 'ghost', 'keyword');
      throw new Error('expected a refusal');
    } catch (error) {
      expect(error).toBeInstanceOf(BlameError);
      expect((error as BlameError).code).toBe('unknownDetector');
      expect((error as BlameError).message).toContain('never measured');
    }
  });
});

describe('removalImpact', () => {
  it('proves a removal unsafe by naming the blocks that would flip', () => {
    const report = removalImpact(fullyObservedBatch(), 'url-reputation');
    expect(report.verdict).toBe('unsafe');
    expect(report.provenSoleBlocks).toBe(20);
    expect(report.examples).toHaveLength(5);
    expect(report.explain).toContain('turns 20 of 100 blocks');
  });

  it('reports safe only when every block had a second blocker', () => {
    const records = repeat('both', 10, chain, { keyword: 'block', 'url-reputation': 'block', pii: 'allow' });
    const report = removalImpact(records, 'url-reputation');
    expect(report.verdict).toBe('safe');
    expect(report.possibleSoleBlocks).toBe(0);
    expect(report.explain).toContain('not a forecast');
  });

  it('reports unknown when short circuiting hid whether anything else would have blocked', () => {
    const report = removalImpact(shortCircuitedBatch(), 'keyword');
    expect(report.verdict).toBe('unknown');
    expect(report.provenSoleBlocks).toBe(0);
    expect(report.possibleSoleBlocks).toBe(80);
    expect(report.explain).toContain('Evaluate the full chain on a sample');
  });

  it('ignores blocked records where the detector was not in the chain', () => {
    const records = [
      ...repeat('old', 10, ['keyword'], { keyword: 'block' }),
      ...repeat('new', 10, ['keyword', 'ml'], { keyword: 'allow', ml: 'block' }),
    ];
    const report = removalImpact(records, 'ml');
    expect(report.blockedRecordsInChain).toBe(10);
    expect(report.verdict).toBe('unsafe');
  });

  it('refuses an unknown detector', () => {
    expect(() => removalImpact(fullyObservedBatch(), 'ghost')).toThrow(/never measured/);
  });
});
