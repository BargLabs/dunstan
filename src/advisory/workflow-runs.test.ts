import { describe, expect, it } from 'vitest';
import { citedWorkflowRunIds, summarizeWorkflowRun } from './workflow-runs.js';

describe('workflow run citations', () => {
  it('reads explicit ids and same-repository Actions links, not bare long numbers', () => {
    expect(
      citedWorkflowRunIds(
        [
          'Run 44549129045 documents this.',
          'https://github.com/Example/project/actions/runs/44549129046',
          'https://github.com/other/project/actions/runs/44549129047',
          'Timestamp 2026112912345.',
        ].join('\n'),
        'example/project',
      ),
    ).toEqual({ ids: [44549129045, 44549129046], truncated: false });
  });

  it('bounds citations to the lowest 20 distinct run ids', () => {
    const text = Array.from({ length: 21 }, (_, i) => `run ${1000000000 + i}`).join(' ');
    const result = citedWorkflowRunIds(text, 'example/project');
    expect(result.ids).toHaveLength(20);
    expect(result.ids[0]).toBe(1000000000);
    expect(result.ids.at(-1)).toBe(1000000019);
    expect(result.truncated).toBe(true);
  });
});

describe('workflow run coverage', () => {
  it('counts outcomes and names skipped jobs', () => {
    expect(
      summarizeWorkflowRun(44549129045, [
        { name: 'typecheck', status: 'completed', conclusion: 'success' },
        { name: 'docs', status: 'completed', conclusion: 'skipped' },
        { name: 'unit', status: 'completed', conclusion: 'failure' },
        { name: 'cancelled shard', status: 'completed', conclusion: 'cancelled' },
        { name: 'policy', status: 'completed', conclusion: 'neutral' },
      ]),
    ).toEqual({
      runId: 44549129045,
      status: 'ok',
      total: 5,
      succeeded: 1,
      skipped: 1,
      failedOrCancelled: 2,
      other: 1,
      incomplete: 0,
      skippedJobs: ['docs'],
      coverage: 'partial',
    });
  });

  it('keeps a skipped run partial even while other jobs remain incomplete', () => {
    const coverage = summarizeWorkflowRun(44549129045, [
      { name: 'docs', status: 'completed', conclusion: 'skipped' },
      { name: 'unit', status: 'in_progress', conclusion: null },
    ]);
    expect(coverage).toMatchObject({ coverage: 'partial', skipped: 1, incomplete: 1 });
  });
});
