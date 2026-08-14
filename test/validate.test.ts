import { describe, expect, it } from 'vitest';
import { BlameError, normalizeAll, normalizeRecord, validateRecord } from '../src/index.js';
import { rec } from './fixtures.js';

const CHAIN = ['keyword', 'url-reputation', 'pii'];

function expectCode(fn: () => unknown, code: string): BlameError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(BlameError);
    const blame = error as BlameError;
    expect(blame.code).toBe(code);
    return blame;
  }
  throw new Error('expected a BlameError but nothing was thrown');
}

describe('normalizeRecord', () => {
  it('accepts a record where every detector in the chain is accounted for', () => {
    const record = rec('r1', CHAIN, { keyword: 'block', 'url-reputation': 'allow', pii: 'abstain' });
    const normalized = normalizeRecord(record);
    expect(normalized.blockers).toEqual(['keyword']);
    expect(normalized.unobserved).toEqual([]);
    expect(normalized.nonBlocking.map((o) => o.detectorId)).toEqual(['pii', 'url-reputation']);
  });

  it('rejects a record that is not an object', () => {
    const error = expectCode(() => normalizeRecord([1, 2]), 'invalidRecord');
    expect(error.message).toContain('an array');
  });

  it('rejects a record with no id', () => {
    expectCode(() => normalizeRecord({ decision: 'allow', chainOrder: ['a'], observations: [] }), 'invalidRecord');
  });

  it('rejects a decision that is not block or allow', () => {
    const record = { ...rec('r1', ['a'], { a: 'allow' }), decision: 'review' };
    const error = expectCode(() => normalizeRecord(record), 'invalidRecord');
    expect(error.message).toContain('A detector may abstain, an outcome may not');
  });

  it('rejects a chainOrder that is not an array', () => {
    expectCode(
      () => normalizeRecord({ id: 'r1', decision: 'allow', chainOrder: 'keyword', observations: [] }),
      'invalidChain',
    );
  });

  it('rejects an empty chainOrder because it drops out of every denominator', () => {
    const error = expectCode(
      () => normalizeRecord({ id: 'r1', decision: 'allow', chainOrder: [], observations: [] }),
      'invalidChain',
    );
    expect(error.message).toContain('denominator');
  });

  it('rejects a detector listed twice in the chain', () => {
    const record = {
      id: 'r1',
      decision: 'allow',
      chainOrder: ['keyword', 'keyword'],
      observations: [{ detectorId: 'keyword', status: 'observed', verdict: 'allow' }],
    };
    const error = expectCode(() => normalizeRecord(record), 'invalidChain');
    expect(error.message).toContain('positions 0 and 1');
  });

  it('rejects an empty detector id in the chain', () => {
    expectCode(
      () => normalizeRecord({ id: 'r1', decision: 'allow', chainOrder: [''], observations: [] }),
      'invalidChain',
    );
  });

  it('rejects an observation for a detector the chain does not contain', () => {
    const record = {
      id: 'r1',
      decision: 'allow',
      chainOrder: ['keyword'],
      observations: [
        { detectorId: 'keyword', status: 'observed', verdict: 'allow' },
        { detectorId: 'ghost', status: 'observed', verdict: 'allow' },
      ],
    };
    expectCode(() => normalizeRecord(record), 'unknownDetector');
  });

  it('rejects two observations for the same detector', () => {
    const record = {
      id: 'r1',
      decision: 'allow',
      chainOrder: ['keyword'],
      observations: [
        { detectorId: 'keyword', status: 'observed', verdict: 'allow' },
        { detectorId: 'keyword', status: 'observed', verdict: 'abstain' },
      ],
    };
    const error = expectCode(() => normalizeRecord(record), 'invalidRecord');
    expect(error.message).toContain('depend on array order');
  });

  it('refuses to invent an observation for a detector the record forgot', () => {
    const record = {
      id: 'r1',
      decision: 'block',
      chainOrder: ['keyword', 'url-reputation'],
      observations: [{ detectorId: 'keyword', status: 'observed', verdict: 'block' }],
    };
    const error = expectCode(() => normalizeRecord(record), 'invalidRecord');
    expect(error.message).toContain('"url-reputation"');
    expect(error.message).toContain('every default is wrong');
  });

  it('rejects an observed run whose verdict is not one of the three', () => {
    const record = {
      id: 'r1',
      decision: 'allow',
      chainOrder: ['keyword'],
      observations: [{ detectorId: 'keyword', status: 'observed', verdict: false }],
    };
    const error = expectCode(() => normalizeRecord(record), 'invalidRecord');
    expect(error.message).toContain('a failed run is not a clean run');
  });

  it('rejects an unobserved run with no recognised reason', () => {
    const record = {
      id: 'r1',
      decision: 'allow',
      chainOrder: ['keyword'],
      observations: [{ detectorId: 'keyword', status: 'unobserved', reason: 'skipped' }],
    };
    expectCode(() => normalizeRecord(record), 'invalidRecord');
  });

  it('rejects a status that is neither observed nor unobserved', () => {
    const record = {
      id: 'r1',
      decision: 'allow',
      chainOrder: ['keyword'],
      observations: [{ detectorId: 'keyword', status: 'ok', verdict: 'allow' }],
    };
    const error = expectCode(() => normalizeRecord(record), 'invalidRecord');
    expect(error.message).toContain('never looked at it');
  });

  it('rejects a NaN latency rather than letting it poison an average', () => {
    const record = {
      id: 'r1',
      decision: 'allow',
      chainOrder: ['keyword'],
      observations: [{ detectorId: 'keyword', status: 'observed', verdict: 'allow', latencyMs: Number.NaN }],
    };
    const error = expectCode(() => normalizeRecord(record), 'invalidRecord');
    expect(error.message).toContain('poisons every aggregate');
  });

  it('rejects a non string detail on an unobserved run', () => {
    const record = {
      id: 'r1',
      decision: 'allow',
      chainOrder: ['keyword'],
      observations: [{ detectorId: 'keyword', status: 'unobserved', reason: 'error', detail: { code: 500 } }],
    };
    expectCode(() => normalizeRecord(record), 'invalidRecord');
  });

  it('rejects a block that no observed detector accounts for', () => {
    const record = {
      id: 'r1',
      decision: 'block',
      chainOrder: ['keyword'],
      observations: [{ detectorId: 'keyword', status: 'unobserved', reason: 'error' }],
    };
    const error = expectCode(() => normalizeRecord(record), 'invalidRecord');
    expect(error.message).toContain('divided among zero blockers');
  });

  it('rejects an allow that some detector was observed blocking', () => {
    const record = {
      id: 'r1',
      decision: 'allow',
      chainOrder: ['keyword'],
      observations: [{ detectorId: 'keyword', status: 'observed', verdict: 'block' }],
    };
    const error = expectCode(() => normalizeRecord(record), 'invalidRecord');
    expect(error.message).toContain('overrode the chain');
  });

  it('rejects a short circuit gap followed by a detector that ran', () => {
    const record = {
      id: 'r1',
      decision: 'block',
      chainOrder: ['keyword', 'url-reputation', 'pii'],
      observations: [
        { detectorId: 'keyword', status: 'observed', verdict: 'block' },
        { detectorId: 'url-reputation', status: 'unobserved', reason: 'short-circuit' },
        { detectorId: 'pii', status: 'observed', verdict: 'allow' },
      ],
    };
    const error = expectCode(() => normalizeRecord(record), 'invalidRecord');
    expect(error.message).toContain('A chain that has stopped stays stopped');
  });

  it('rejects a short circuit gap that no earlier verdict explains', () => {
    const record = rec('r1', CHAIN, {
      keyword: 'abstain',
      'url-reputation': 'short-circuit',
      pii: 'short-circuit',
    });
    const error = expectCode(() => normalizeRecord(record), 'invalidRecord');
    expect(error.message).toContain('does not say what stopped the chain');
  });

  it('rejects a block that short circuited before anything ran at all', () => {
    const record = {
      id: 'r1',
      decision: 'block',
      chainOrder: ['keyword', 'url-reputation', 'pii'],
      observations: [
        { detectorId: 'keyword', status: 'unobserved', reason: 'short-circuit' },
        { detectorId: 'url-reputation', status: 'unobserved', reason: 'short-circuit' },
        { detectorId: 'pii', status: 'unobserved', reason: 'short-circuit' },
      ],
    };
    expectCode(() => normalizeRecord(record), 'invalidRecord');
  });

  it('accepts a disabled gap before a detector that ran, since disabling stops nothing', () => {
    const record = rec('r1', CHAIN, { keyword: 'disabled', 'url-reputation': 'block', pii: 'short-circuit' });
    const normalized = normalizeRecord(record);
    expect(normalized.decision).toBe('block');
    expect(normalized.unobserved.map((o) => `${o.detectorId}:${o.reason}`)).toEqual([
      'keyword:disabled',
      'pii:short-circuit',
    ]);
    expect(normalized.blockers).toEqual(['url-reputation']);
  });

  it('accepts an allow whose gaps are all budget exhaustion', () => {
    const record = rec('r1', CHAIN, {
      keyword: 'allow',
      'url-reputation': 'budget-exhausted',
      pii: 'budget-exhausted',
    });
    expect(normalizeRecord(record).decision).toBe('allow');
  });

  it('validateRecord hands back the same four fields', () => {
    const record = rec('r1', CHAIN, { keyword: 'block', 'url-reputation': 'allow', pii: 'allow' });
    const validated = validateRecord(record);
    expect(Object.keys(validated).sort()).toEqual(['chainOrder', 'decision', 'id', 'observations']);
  });

  it('normalizeAll reports which index in the batch was bad', () => {
    const good = rec('r1', ['a'], { a: 'allow' });
    const bad = { id: 'r2', decision: 'allow', chainOrder: ['a'], observations: [] };
    const error = expectCode(() => normalizeAll([good, bad]), 'invalidRecord');
    expect(error.message).toContain('Record at index 1');
  });

  it('normalizeAll refuses anything that is not an array', () => {
    expectCode(() => normalizeAll({ records: [] }), 'invalidOptions');
  });
});
