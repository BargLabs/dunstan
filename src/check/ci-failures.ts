// CI failures the block does not declare (DRAFT 0.2.0, spec D.19): a finding beside the verdict,
// never part of it. A pure function of the block and the evidence, so `dunstan check --ci-failures`
// writes it and offline verify recomputes it from the record alone. It reads the counted check runs
// exactly as section 7.5 counts them (countedCheckRuns: the latest run per key, less the checker's
// own runs and their earlier runs), and the failed counts the declared junit records' testRecords
// entries already hold. It reads no prose and decides no row.

import { countedCheckRuns, NOT_FAILED_CONCLUSIONS, sameRecord } from './checks.js';
import { absentSection, unreadReason } from './rows.js';
import type { Block, CheckRun, CiFailure, CiFailures, Evidence, JunitRecord } from './types.js';

// Section 7.5's closed list: a completed run whose conclusion is not `success`, `skipped` or
// `neutral`, including no conclusion and one the spec does not name, failed.
function failed(run: CheckRun): boolean {
  return (
    run.status === 'completed' &&
    (run.conclusion === null || !NOT_FAILED_CONCLUSIONS.includes(run.conclusion))
  );
}

// The finding, in this order: a failure the block does not declare is `not_declared`, whatever else
// is unread or unfinished; otherwise a read that cannot show every failure is `unverifiable`, with
// the reason section 7.5 would give; otherwise failures, every one declared, are `declared`;
// otherwise `none`, which needs at least one counted run concluded `success`.
export function ciFailures(block: Block, evidence: Evidence): CiFailures {
  const failures: CiFailure[] = [];
  const checksDeclared = block.checks !== undefined;
  const section = evidence.checkRuns;
  let reason: string | undefined;
  let runs: CheckRun[] = [];
  if (section === undefined) reason = absentSection('checkRuns');
  else if (section.status !== 'ok') reason = unreadReason(section);
  else {
    runs = countedCheckRuns(section.runs, section.excludedIds);
    for (const run of runs.filter(failed)) {
      failures.push({
        kind: 'check_run',
        id: run.id,
        name: run.name,
        conclusion: run.conclusion,
        declared: checksDeclared,
      });
    }
    if (section.commit !== evidence.pullRequest.headSha) reason = 'check_runs_not_at_head';
    else if (runs.length === 0) reason = 'no_check_runs';
    else if (runs.some((r) => r.status !== 'completed')) reason = 'checks_incomplete';
  }

  // Each declared junit record once, in testRecords order; its failures are declared when a tests
  // entry naming it declares `failures`. A record that was not read adds nothing: the job that
  // writes it is a check run, counted above.
  const junit = (block.tests ?? []).filter((t) => t.record.kind === 'junit');
  for (const entry of evidence.testRecords ?? []) {
    const named = junit.filter((t) => sameRecord(t.record as JunitRecord, entry.record));
    if (named.length === 0 || entry.status !== 'ok') continue;
    const declared = named.some((t) => t.failures !== undefined);
    for (const run of entry.runs) {
      if (run.failed > 0) {
        failures.push({
          kind: 'test_record',
          record: entry.record,
          runId: run.runId,
          failed: run.failed,
          declared,
        });
      }
    }
  }

  const countedCheckRunsValue = section?.status === 'ok' ? runs.length : null;
  const finding = (state: CiFailures['state'], why?: string): CiFailures => ({
    state,
    ...(why === undefined ? {} : { reason: why }),
    countedCheckRuns: countedCheckRunsValue,
    failures,
  });
  if (failures.some((f) => !f.declared)) return finding('not_declared');
  if (reason !== undefined) return finding('unverifiable', reason);
  if (failures.length > 0) return finding('declared');
  if (!runs.some((r) => r.conclusion === 'success')) {
    return finding('unverifiable', 'no_succeeded_check_runs');
  }
  return finding('none');
}
