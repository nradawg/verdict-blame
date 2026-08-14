import { describe, expect, it } from 'vitest';
import { attribute, runChain, type Detector, type Verdict } from '../src/index.js';

function detector(id: string, verdict: Verdict, enabled?: boolean): Detector<string> {
  return enabled === undefined ? { id, run: () => verdict } : { id, run: () => verdict, enabled };
}

function reasons(record: { observations: readonly { detectorId: string }[] }): string[] {
  return record.observations.map((o) => {
    const entry = o as { detectorId: string; status: string; verdict?: string; reason?: string };
    return `${entry.detectorId}:${entry.status === 'observed' ? entry.verdict : entry.reason}`;
  });
}

describe('runChain', () => {
  it('records a verdict for every detector when nothing stops the chain', async () => {
    const record = await runChain(
      'input',
      [detector('a', 'allow'), detector('b', 'abstain'), detector('c', 'allow')],
      { id: 'r1' },
    );
    expect(record.decision).toBe('allow');
    expect(reasons(record)).toEqual(['a:allow', 'b:abstain', 'c:allow']);
    expect(attribute(record).kind).toBe('clean');
  });

  it('marks everything after a short circuit as short circuited rather than omitting it', async () => {
    const ran: string[] = [];
    const spy = (id: string, verdict: Verdict): Detector<string> => ({
      id,
      run: () => {
        ran.push(id);
        return verdict;
      },
    });
    const record = await runChain('input', [spy('a', 'block'), spy('b', 'allow'), spy('c', 'allow')], {
      id: 'r1',
    });
    expect(ran).toEqual(['a']);
    expect(reasons(record)).toEqual(['a:block', 'b:short-circuit', 'c:short-circuit']);
    expect(attribute(record).kind).toBe('undetermined');
  });

  it('turns off short circuiting and then the same input is overdetermined', async () => {
    const record = await runChain('input', [detector('a', 'block'), detector('b', 'block'), detector('c', 'allow')], {
      id: 'r1',
      shortCircuit: false,
    });
    const blame = attribute(record);
    expect(blame.kind).toBe('overdetermined');
    expect(blame.blockers).toEqual(['a', 'b']);
  });

  it('keeps a disabled detector in the chain so its coverage stays visible', async () => {
    const record = await runChain('input', [detector('a', 'block', false), detector('b', 'block')], { id: 'r1' });
    expect(record.chainOrder).toEqual(['a', 'b']);
    expect(reasons(record)).toEqual(['a:disabled', 'b:block']);
  });

  it('labels a detector after a stop as short circuited even when it is also disabled', async () => {
    const record = await runChain('input', [detector('a', 'block'), detector('b', 'allow', false)], { id: 'r1' });
    // Reporting "disabled" here would send somebody to flip a flag that would
    // have changed nothing, because the chain had already stopped.
    expect(reasons(record)).toEqual(['a:block', 'b:short-circuit']);
  });

  it('records the detectors a budget cut off', async () => {
    let now = 0;
    const clock = () => now;
    const slow: Detector<string> = {
      id: 'slow',
      run: () => {
        now += 50;
        return 'allow';
      },
    };
    const record = await runChain('input', [slow, detector('b', 'allow'), detector('c', 'allow')], {
      id: 'r1',
      budgetMs: 40,
      clock,
    });
    expect(reasons(record)).toEqual(['slow:allow', 'b:budget-exhausted', 'c:budget-exhausted']);
    expect(attribute(record).kind).toBe('unverified');
  });

  it('records a thrown detector as a gap with the message attached', async () => {
    const broken: Detector<string> = {
      id: 'broken',
      run: () => {
        throw new Error('upstream 503');
      },
    };
    const record = await runChain('input', [broken, detector('b', 'allow')], { id: 'r1' });
    const first = record.observations[0];
    expect(first?.status).toBe('unobserved');
    expect(first && first.status === 'unobserved' ? first.detail : '').toBe('upstream 503');
    expect(record.decision).toBe('allow');
    expect(attribute(record).kind).toBe('unverified');
  });

  it('rethrows a detector failure when the caller asked it to', async () => {
    const broken: Detector<string> = {
      id: 'broken',
      run: () => {
        throw new Error('upstream 503');
      },
    };
    await expect(runChain('input', [broken], { id: 'r1', onDetectorError: 'throw' })).rejects.toThrow('upstream 503');
  });

  it('awaits an async detector', async () => {
    const slow: Detector<string> = { id: 'slow', run: async (): Promise<Verdict> => 'block' };
    const record = await runChain('input', [slow, detector('b', 'allow')], { id: 'r1', shortCircuit: false });
    expect(record.decision).toBe('block');
  });

  it('refuses a detector that returns a boolean instead of a verdict', async () => {
    const sloppy = { id: 'sloppy', run: () => true } as unknown as Detector<string>;
    await expect(runChain('input', [sloppy], { id: 'r1' })).rejects.toThrow(/a boolean false is ambiguous/);
  });

  it('refuses two detectors sharing an id', async () => {
    await expect(runChain('input', [detector('a', 'allow'), detector('a', 'block')], { id: 'r1' })).rejects.toThrow(
      /merge into one row in every rollup/,
    );
  });

  it('refuses an empty chain', async () => {
    await expect(runChain('input', [], { id: 'r1' })).rejects.toThrow(/at least one detector/);
  });

  it('refuses a detector with no run function', async () => {
    const broken = { id: 'a' } as unknown as Detector<string>;
    await expect(runChain('input', [broken], { id: 'r1' })).rejects.toThrow(/no run function/);
  });

  it('refuses a detector with no id', async () => {
    const broken = { run: () => 'allow' } as unknown as Detector<string>;
    await expect(runChain('input', [broken], { id: 'r1' })).rejects.toThrow(/cannot be audited later/);
  });

  it('refuses a run with no input id, because a generated one joins to nothing', async () => {
    await expect(runChain('input', [detector('a', 'allow')], { id: '' })).rejects.toThrow(/would not join/);
  });

  it('refuses a budget of zero rather than skipping the whole chain', async () => {
    await expect(runChain('input', [detector('a', 'allow')], { id: 'r1', budgetMs: 0 })).rejects.toThrow(
      /positive finite number/,
    );
  });

  it('refuses an onDetectorError setting it does not recognise', async () => {
    await expect(
      runChain('input', [detector('a', 'allow')], { id: 'r1', onDetectorError: 'ignore' as 'record' }),
    ).rejects.toThrow(/only settings are/);
  });

  it('measures latency per detector', async () => {
    let now = 0;
    const clock = () => now;
    const timed: Detector<string> = {
      id: 'timed',
      run: () => {
        now += 14;
        return 'allow';
      },
    };
    const record = await runChain('input', [timed], { id: 'r1', clock });
    const first = record.observations[0];
    expect(first?.latencyMs).toBe(14);
  });

  it('produces records the rest of the module accepts without further checking', async () => {
    const record = await runChain('input', [detector('a', 'allow'), detector('b', 'block'), detector('c', 'allow')], {
      id: 'r1',
    });
    const blame = attribute(record);
    expect(blame.decision).toBe('block');
    expect(blame.unobserved.map((o) => o.detectorId)).toEqual(['c']);
  });
});
