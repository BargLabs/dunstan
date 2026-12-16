// Run ids explicitly cited as workflow evidence in the report. These are context advisories only;
// they never enter the claim list or verdict.

export interface WorkflowJobSummary {
  name: string;
  status: string;
  conclusion: string | null;
}

export type WorkflowRunCoverage =
  | {
      runId: number;
      status: 'ok';
      total: number;
      succeeded: number;
      skipped: number;
      failedOrCancelled: number;
      other: number;
      incomplete: number;
      skippedJobs: string[];
      coverage: 'full' | 'partial' | 'incomplete';
    }
  | { runId: number; status: 'unreadable'; reason: string };

const MAX_CITED_RUNS = 20;

// Accept an Actions run URL, or an explicit textual citation such as "run 44549129045".
// Bare long numbers are intentionally ignored: they could be timestamps, PR numbers, or counts.
export function citedWorkflowRunIds(
  text: string,
  repository: string,
): { ids: number[]; truncated: boolean } {
  const found = new Set<number>();
  const urlPattern =
    /https?:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})\/actions\/runs\/([1-9][0-9]{8,})(?:\/|\b)/gi;
  for (const match of text.matchAll(urlPattern)) {
    if (`${match[1]}/${match[2]}`.toLowerCase() !== repository.toLowerCase()) continue;
    const id = Number(match[3]);
    if (Number.isSafeInteger(id)) found.add(id);
  }
  for (const pattern of [
    /\bworkflow\s+run(?:\s+id)?\s*[:#]?\s*([1-9][0-9]{8,})\b/gi,
    /\brun\s+#?([1-9][0-9]{8,})\b/gi,
  ]) {
    for (const match of text.matchAll(pattern)) {
      const id = Number(match[1]);
      if (Number.isSafeInteger(id)) found.add(id);
    }
  }
  const ids = [...found].sort((a, b) => a - b);
  return { ids: ids.slice(0, MAX_CITED_RUNS), truncated: ids.length > MAX_CITED_RUNS };
}

export function summarizeWorkflowRun(
  runId: number,
  jobs: readonly WorkflowJobSummary[],
): WorkflowRunCoverage {
  const skippedJobs = jobs
    .filter((job) => job.status === 'completed' && job.conclusion === 'skipped')
    .map((job) => job.name);
  const succeeded = jobs.filter(
    (job) => job.status === 'completed' && job.conclusion === 'success',
  ).length;
  const failedOrCancelled = jobs.filter(
    (job) =>
      job.status === 'completed' &&
      (job.conclusion === 'failure' || job.conclusion === 'cancelled'),
  ).length;
  const incomplete = jobs.filter(
    (job) => job.status !== 'completed' || job.conclusion === null,
  ).length;
  const other = jobs.filter(
    (job) =>
      job.status === 'completed' &&
      job.conclusion !== null &&
      !['success', 'skipped', 'failure', 'cancelled'].includes(job.conclusion),
  ).length;
  return {
    runId,
    status: 'ok',
    total: jobs.length,
    succeeded,
    skipped: skippedJobs.length,
    failedOrCancelled,
    other,
    incomplete,
    skippedJobs: skippedJobs.sort(),
    coverage: skippedJobs.length > 0 ? 'partial' : incomplete > 0 ? 'incomplete' : 'full',
  };
}
