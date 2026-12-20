// A small in-memory GitHub for tests: a fetch function that answers the REST and GraphQL reads the
// evidence reader makes, from a scenario object. Any request the scenario does not cover answers 404,
// and every request is logged so tests can assert what was (and was not) read.

import { deflateRawSync } from 'node:zlib';

export const REPO = 'example-org/example-repo';
export const HEAD = 'a11ce5e0c0ffee00d00dfeed0000111122223333';
export const MERGE = 'feedface00000000000000000000000000000001';

export interface Scenario {
  pr: Record<string, unknown>;
  // A pull request that moves while it is read (a push, a new base, a close): the n-th read of it
  // answers `pr` with prMoves[n] over it, the last once they run out.
  prMoves?: Record<string, unknown>[];
  files?: Record<string, unknown>[];
  closing?: string[] | null;
  issues?: Record<string, number>;
  // An issue transferred to another repository: `owner/repo#N` -> the `owner/repo#M` GitHub answers
  // it as. GitHub answers the old name with a 301 to the new one; fetch follows it, so the old path
  // answers with the new identity here.
  transferred?: Record<string, string>;
  // `owner/repo#N` -> the body the issue read answers with, in place of the one GitHub would send.
  issueBodies?: Record<string, unknown>;
  // Spec 0.1.4, the close-event query: `owner/repo#N` -> the issue or pull request GitHub answers,
  // with its `__typename` (`Issue` unless given), its state and its ClosedEvents as GitHub sends
  // them (`{createdAt, closer}`), null for no such item, or an HTTP status. One not listed answers an
  // open issue with none.
  closeEvents?: Record<
    string,
    { type?: string; state?: string; events?: unknown[] } | null | number
  >;
  // The pull request's side of the close query: its base, the default branch (null for none), its
  // commit oids and the count GitHub gives for them, or an HTTP status for the whole query.
  baseRef?: string;
  defaultBranch?: string | null;
  prCommits?: string[];
  prCommitsTotal?: number;
  prCommitsStatus?: number;
  // DRAFT 0.2.0 (D.16), the commit trailers query: the answers GitHub gives, page by page, the
  // first for no cursor and each next one for the cursor the one before it ends with; or an HTTP
  // status for every page. With neither, the query answers 404.
  commitMessagePages?: unknown[];
  commitMessagesStatus?: number;
  repositories?: Record<string, number>;
  commits?: Record<string, number>;
  // `${base}...${head}` -> behind_by, or an HTTP status when it is >= 400.
  compare?: Record<string, number>;
  // DRAFT 0.2.0 (D.18): `${base}...${head}` -> the comparison's status, its commits oldest first
  // (each with its parents) and the total GitHub gives for them, which a test can set above the
  // commits listed to stand for a list GitHub cut short. Paged as GitHub pages it. Takes the place
  // of `compare` for that key. `files`, when given, is the comparison's file list as GitHub answers
  // it on the first page (the agent's own comparison, base...handback head); absent, the answer
  // carries no `files` member.
  compareCommits?: Record<
    string,
    {
      status: string;
      totalCommits?: number;
      commits: { sha: string; parents: string[] }[];
      files?: Record<string, unknown>[];
    }
  >;
  // DRAFT 0.2.0 (D.18): sha -> one commit as the commit API answers it, its parents and the files
  // it changes (as GitHub lists them, paged), or an HTTP status.
  commitDetails?: Record<string, { parents: string[]; files: Record<string, unknown>[] } | number>;
  checkRuns?: Record<string, unknown>[];
  checkRunsStatus?: number;
  workflowRuns?: Record<string, unknown>[];
  // An HTTP status for the listing of every workflow run at a head (spec 0.1.4, amended 2026-10-13).
  workflowRunsStatus?: number;
  // A run's jobs at their latest attempt: a name, which answers a job of attempt 1 that ran from
  // JOB_STARTED to JOB_COMPLETED, or the job as GitHub sends it, over those defaults.
  jobs?: Record<number, (string | Record<string, unknown>)[]>;
  // A run's artifacts. One without `created_at` is answered as created at ARTIFACT_CREATED, inside
  // the default job's window; give `created_at: undefined` for an artifact that has none.
  artifacts?: Record<number, Record<string, unknown>[]>;
  zips?: Record<number, Uint8Array>;
  // GitHub answers an artifact download without a token with 401 "Requires authentication", even
  // on a public repository (observed 2026-11-02). True: a zip read without an authorization header
  // answers so.
  artifactNeedsToken?: boolean;
  deployments?: Record<string, unknown>[];
  statuses?: Record<number, Record<string, unknown>[]>;
  comments?: Record<string, unknown>[];
  // The advisory's path query: `${commit}:${path}` -> the object GitHub answers (its `__typename`
  // and whatever else a test puts beside it), null for no object, or an HTTP status when it is a
  // number. An expression not listed answers null.
  objects?: Record<string, Record<string, unknown> | null | number>;
  // path (without query) -> sequence of statuses to answer before the real answer.
  flaky?: Record<string, number[]>;
}

// The default job's window and its artifact's creation (spec 0.1.8, section 7.5).
export const JOB_STARTED = '2026-10-01T12:00:00Z';
export const JOB_COMPLETED = '2026-10-01T12:10:00Z';
export const ARTIFACT_CREATED = '2026-10-01T12:05:00Z';

export function basePullRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 7,
    state: 'open',
    merged: false,
    merged_at: null,
    merge_commit_sha: 'aaaabbbbccccddddeeeeffff0000111122223333',
    changed_files: 2,
    head: { sha: HEAD },
    base: { ref: 'main', repo: { full_name: REPO } },
    body: 'no block here',
    ...overrides,
  };
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', etag: `"${status}"`, ...headers },
  });
}

function page<T>(items: T[], url: URL): T[] {
  const perPage = Number(url.searchParams.get('per_page') ?? '30');
  const n = Number(url.searchParams.get('page') ?? '1');
  return items.slice((n - 1) * perPage, n * perPage);
}

export interface FakeGitHub {
  fetch: typeof fetch;
  requests: string[];
  // The body of every GraphQL request, as sent.
  graphql: string[];
}

export function fakeGitHub(scenario: Scenario): FakeGitHub {
  const requests: string[] = [];
  const graphql: string[] = [];
  const flaky = structuredClone(scenario.flaky ?? {});
  let prReads = 0;
  const fake = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    );
    const path = url.pathname;
    requests.push(`${init?.method ?? 'GET'} ${path}${url.search}`);
    const pending = flaky[path];
    if (pending !== undefined && pending.length > 0) {
      const status = pending.shift() as number;
      return json(
        status,
        { message: 'flaky' },
        status === 403 ? { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '0' } : {},
      );
    }
    const base = `/repos/${REPO}`;
    const n = (m: RegExpExecArray) => Number(m[1]);

    if (path === '/graphql') {
      const text = typeof init?.body === 'string' ? init.body : '';
      graphql.push(text);
      const body = JSON.parse(text === '' ? '{}' : text) as {
        query?: string;
        variables?: {
          expression?: string;
          owner?: string;
          name?: string;
          number?: number;
          after?: string | null;
        };
      };
      const v = body.variables ?? {};
      // A page of 100 from the cursor `c<offset>`, as GitHub's connections page.
      const pageOf = <T>(items: T[]) => {
        const from = v.after === null || v.after === undefined ? 0 : Number(v.after.slice(1));
        const nodes = items.slice(from, from + 100);
        const more = from + 100 < items.length;
        return {
          nodes,
          pageInfo: { hasNextPage: more, endCursor: more ? `c${from + 100}` : null },
        };
      };
      if (body.query?.includes('object(expression') === true) {
        const answer = scenario.objects?.[v.expression ?? ''] ?? null;
        if (typeof answer === 'number') return json(answer, { message: 'error' });
        return json(200, { data: { repository: { object: answer } } });
      }
      if (body.query?.includes('issueOrPullRequest') === true) {
        const listed = scenario.closeEvents?.[`${v.owner}/${v.name}#${v.number}`];
        const answer = listed === undefined ? {} : listed;
        if (typeof answer === 'number') return json(answer, { message: 'error' });
        const item =
          answer === null
            ? null
            : {
                __typename: answer.type ?? 'Issue',
                state: answer.state ?? 'OPEN',
                timelineItems: pageOf(answer.events ?? []),
              };
        return json(200, { data: { repository: { issueOrPullRequest: item } } });
      }
      if (body.query?.includes('messageBody') === true) {
        const pages = scenario.commitMessagePages;
        if (scenario.commitMessagesStatus !== undefined || pages === undefined) {
          return json(scenario.commitMessagesStatus ?? 404, { message: 'error' });
        }
        const endCursor = (p: unknown) =>
          (
            p as {
              data?: { repository?: { pullRequest?: { commits?: { pageInfo?: unknown } } } };
            }
          ).data?.repository?.pullRequest?.commits?.pageInfo as { endCursor?: unknown } | undefined;
        const at =
          v.after === null || v.after === undefined
            ? 0
            : pages.findIndex((_, i) => i > 0 && endCursor(pages[i - 1])?.endCursor === v.after);
        return at < 0 ? json(404, { message: 'no such cursor' }) : json(200, pages[at]);
      }
      if (body.query?.includes('baseRefName') === true) {
        if (scenario.prCommitsStatus !== undefined) {
          return json(scenario.prCommitsStatus, { message: 'error' });
        }
        const oids = scenario.prCommits ?? [HEAD];
        const defaultBranch =
          scenario.defaultBranch === undefined ? 'main' : scenario.defaultBranch;
        return json(200, {
          data: {
            repository: {
              defaultBranchRef: defaultBranch === null ? null : { name: defaultBranch },
              pullRequest: {
                baseRefName: scenario.baseRef ?? 'main',
                commits: {
                  totalCount: scenario.prCommitsTotal ?? oids.length,
                  ...pageOf(oids.map((oid) => ({ commit: { oid } }))),
                },
              },
            },
          },
        });
      }
      if (scenario.closing === undefined) {
        return json(200, { data: { repository: { pullRequest: {} } } });
      }
      const connection =
        scenario.closing === null
          ? null
          : {
              nodes: scenario.closing.map((ref) => {
                const [nameWithOwner, number] = ref.split('#');
                return { number: Number(number), repository: { nameWithOwner } };
              }),
              pageInfo: { hasNextPage: false, endCursor: null },
            };
      return json(200, {
        data: { repository: { pullRequest: { closingIssuesReferences: connection } } },
      });
    }
    if (path === `${base}/pulls/${scenario.pr.number}`) {
      const moves = scenario.prMoves ?? [];
      const move = moves[Math.min(prReads++, moves.length - 1)];
      return json(200, move === undefined ? scenario.pr : { ...scenario.pr, ...move });
    }
    if (path === `${base}/pulls/${scenario.pr.number}/files`) {
      return json(200, page(scenario.files ?? [], url));
    }
    if (path === `${base}/issues/${scenario.pr.number}/comments`) {
      return json(200, page(scenario.comments ?? [], url));
    }
    if (path === `${base}/deployments`) {
      const sha = url.searchParams.get('sha');
      const env = url.searchParams.get('environment');
      const all = (scenario.deployments ?? [])
        .filter((d) => d.environment === env && (sha === null || d.sha === sha))
        .sort((a, b) => (String(b.created_at) < String(a.created_at) ? -1 : 1));
      return json(200, page(all, url));
    }

    const routes: [RegExp, (m: RegExpExecArray) => Response][] = [
      [
        /^\/repos\/([^/]+\/[^/]+)$/,
        (m) => {
          const status = scenario.repositories?.[m[1] as string] ?? (m[1] === REPO ? 200 : 404);
          return json(status, { full_name: m[1] });
        },
      ],
      [
        /^\/repos\/([^/]+\/[^/]+)\/issues\/([0-9]+)$/,
        (m) => {
          const key = `${m[1]}#${m[2]}`;
          const [repo, number] = (scenario.transferred?.[key] ?? key).split('#');
          const body = scenario.issueBodies?.[key] ?? {
            number: Number(number),
            repository_url: `https://api.github.com/repos/${repo}`,
          };
          return json(scenario.issues?.[key] ?? 404, body);
        },
      ],
      [
        /^\/repos\/[^/]+\/[^/]+\/git\/commits\/([0-9a-f]{40})$/,
        (m) => json(scenario.commits?.[m[1] as string] ?? 404, { sha: m[1] }),
      ],
      [
        /^\/repos\/[^/]+\/[^/]+\/compare\/([0-9a-f]{40}\.\.\.[0-9a-f]{40})$/,
        (m) => {
          const listed = scenario.compareCommits?.[m[1] as string];
          if (listed !== undefined) {
            const commits = listed.commits.map((c) => ({
              sha: c.sha,
              parents: c.parents.map((sha) => ({ sha })),
            }));
            return json(200, {
              status: listed.status,
              behind_by: listed.status === 'behind' || listed.status === 'diverged' ? 1 : 0,
              total_commits: listed.totalCommits ?? commits.length,
              commits: page(commits, url),
              ...(listed.files === undefined || (url.searchParams.get('page') ?? '1') !== '1'
                ? {}
                : { files: listed.files }),
            });
          }
          const answer = scenario.compare?.[m[1] as string];
          if (answer === undefined) return json(404, { message: 'Not Found' });
          return answer >= 400
            ? json(answer, { message: 'error' })
            : json(200, { behind_by: answer });
        },
      ],
      [
        /^\/repos\/[^/]+\/[^/]+\/commits\/([0-9a-f]{40})$/,
        (m) => {
          const answer = scenario.commitDetails?.[m[1] as string];
          if (answer === undefined) return json(404, { message: 'Not Found' });
          if (typeof answer === 'number') return json(answer, { message: 'error' });
          return json(200, {
            sha: m[1],
            parents: answer.parents.map((sha) => ({ sha })),
            files: page(answer.files, url),
          });
        },
      ],
      [
        /^\/repos\/[^/]+\/[^/]+\/commits\/([0-9a-f]{40})\/check-runs$/,
        () => {
          if (scenario.checkRunsStatus !== undefined) {
            return json(scenario.checkRunsStatus, { message: 'x' });
          }
          const runs = scenario.checkRuns ?? [];
          return json(200, { total_count: runs.length, check_runs: page(runs, url) });
        },
      ],
      [
        /^\/repos\/[^/]+\/[^/]+\/actions\/workflows\/([^/]+)\/runs$/,
        (m) => {
          if (scenario.workflowRuns === undefined) return json(404, { message: 'Not Found' });
          const runs = scenario.workflowRuns.filter(
            (r) =>
              String(r.path).endsWith(`/${m[1]}`) &&
              r.head_sha === url.searchParams.get('head_sha'),
          );
          return json(200, { total_count: runs.length, workflow_runs: page(runs, url) });
        },
      ],
      [
        /^\/repos\/[^/]+\/[^/]+\/actions\/runs$/,
        () => {
          if (scenario.workflowRunsStatus !== undefined) {
            return json(scenario.workflowRunsStatus, { message: 'x' });
          }
          const runs = (scenario.workflowRuns ?? []).filter(
            (r) => r.head_sha === url.searchParams.get('head_sha'),
          );
          return json(200, { total_count: runs.length, workflow_runs: page(runs, url) });
        },
      ],
      [
        /^\/repos\/[^/]+\/[^/]+\/actions\/runs\/([0-9]+)\/jobs$/,
        (m) => {
          const jobs = (scenario.jobs?.[n(m)] ?? []).map((job, i) => ({
            id: i + 1,
            run_attempt: 1,
            started_at: JOB_STARTED,
            completed_at: JOB_COMPLETED,
            ...(typeof job === 'string' ? { name: job } : job),
          }));
          return json(200, { total_count: jobs.length, jobs: page(jobs, url) });
        },
      ],
      [
        /^\/repos\/[^/]+\/[^/]+\/actions\/runs\/([0-9]+)\/artifacts$/,
        (m) => {
          const name = url.searchParams.get('name');
          const artifacts = (scenario.artifacts?.[n(m)] ?? [])
            .filter((a) => name === null || a.name === name)
            .map((a) => ({ created_at: ARTIFACT_CREATED, ...a }));
          return json(200, { total_count: artifacts.length, artifacts: page(artifacts, url) });
        },
      ],
      [
        /^\/repos\/[^/]+\/[^/]+\/actions\/artifacts\/([0-9]+)\/zip$/,
        (m) => {
          const headers = new Headers(init?.headers);
          if (scenario.artifactNeedsToken === true && !headers.has('authorization')) {
            return json(401, { message: 'Requires authentication' });
          }
          const zip = scenario.zips?.[n(m)];
          return zip === undefined ? json(410, { message: 'Gone' }) : new Response(zip);
        },
      ],
      [
        /^\/repos\/[^/]+\/[^/]+\/deployments\/([0-9]+)\/statuses$/,
        (m) => json(200, page(scenario.statuses?.[n(m)] ?? [], url)),
      ],
    ];
    for (const [pattern, answer] of routes) {
      const m = pattern.exec(path);
      if (m !== null) return answer(m);
    }
    return json(404, { message: 'Not Found' });
  };
  return { fetch: fake as typeof fetch, requests, graphql };
}

// A ZIP archive (deflated entries) for artifact downloads.
export function makeZip(files: Record<string, string>): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const nameBytes = Buffer.from(name, 'utf8');
    const raw = Buffer.from(text, 'utf8');
    const data = deflateRawSync(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, directory, end]));
}

export function junitXml(cases: ('pass' | 'fail' | 'error' | 'skip')[]): string {
  const body = cases
    .map((c, i) => {
      const inner =
        c === 'fail'
          ? '<failure message="x"/>'
          : c === 'error'
            ? '<error/>'
            : c === 'skip'
              ? '<skipped/>'
              : '';
      return `    <testcase name="t${i}" classname="suite">${inner}</testcase>`;
    })
    .join('\n');
  // Suite-level counts deliberately disagree with the test cases: they are never read.
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites tests="999" failures="999">\n  <testsuite name="suite" tests="999">\n${body}\n  </testsuite>\n</testsuites>\n`;
}
