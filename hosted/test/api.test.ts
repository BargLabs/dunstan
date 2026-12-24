// The hosted API in process, with D1 and R2 from Miniflare and GitHub answering from recorded
// responses: a check returns a signed record that verifies; errors are HTTP errors with no verdict
// and no record (acceptance iii); retention 0 stores nothing.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { countingBody, MiB } from '../../src/__tests__/streams.js';
import type { GitHubClient } from '../../src/evidence/http.js';
import { githubReaders } from '../../src/pipeline/check-pull-request.js';
import { verifyRecord } from '../../src/record/verify.js';
import { canonicalize, sha256Hex } from '../../src/spec/jcs.js';
import { type JsonValue, parseStrictJson } from '../../src/spec/json.js';
import { setRetentionSql } from '../scripts/set-retention.js';
import { type Deps, handle } from '../src/app.js';
import { utf8 } from '../src/encoding.js';
import type { RecordBucket } from '../src/env.js';
import { verifySsh } from '../src/sshsig.js';
import {
  type Answer,
  checkRequest,
  type Emulated,
  emulators,
  fakeNetwork,
  INSTALLATION,
  installationPayload,
  issueKey,
  PR,
  REPO,
  recorded,
  recordedGitHub,
  SCENARIO_BLOCK,
  scenarioReport,
  webhook,
} from './support.js';

const CHECKER = { name: 'dunstan', version: '0.1.31', digest: { sha256: 'a'.repeat(64) } };
const NOW = new Date('2026-10-04T12:00:00Z');
// The Worker's artifact budgets (docs/hosted.md, "Artifact size").
const WORKER_ARCHIVE_BUDGET = 24 * MiB;
const WORKER_ENTRY_LIMIT = 16 * MiB;

let emulated: Emulated;
let key: string;

function deps(answers?: Map<string, Answer>): Deps & { requests: { url: string }[] } {
  const network = fakeNetwork(answers);
  return {
    checker: CHECKER,
    network: network.fetch,
    now: () => NOW,
    sleep: async () => {},
    requests: network.requests,
  };
}

// An in-memory bucket that stamps every object it stores with one `uploaded`, as R2's put does with
// its own clock, and answers it from put, get and list.
function stampingBucket(uploaded: Date): RecordBucket {
  const objects = new Map<string, string>();
  return {
    async put(key, value) {
      objects.set(key, value);
      return { key, uploaded };
    },
    async get(key) {
      const value = objects.get(key);
      return value === undefined ? null : { key, uploaded, text: async () => value };
    },
    async delete(keys) {
      for (const k of typeof keys === 'string' ? [keys] : keys) objects.delete(k);
    },
    async list(options) {
      const prefix = options?.prefix ?? '';
      const keys = [...objects.keys()].filter((k) => k.startsWith(prefix));
      return {
        objects: keys.map((k) => ({ key: k, uploaded })),
        delimitedPrefixes: [],
        truncated: false,
      };
    },
  };
}

async function storedCount(): Promise<number> {
  return (await emulated.env.RECORDS.list({ prefix: 'records/' })).objects.length;
}

beforeAll(async () => {
  emulated = await emulators();
});
afterAll(async () => {
  await emulated.mf.dispose();
});
beforeEach(async () => {
  const env = emulated.env;
  await env.DB.prepare('DELETE FROM api_keys').run();
  await env.DB.prepare('DELETE FROM installations').run();
  const listed = await env.RECORDS.list({ prefix: 'records/' });
  if (listed.objects.length > 0) await env.RECORDS.delete(listed.objects.map((o) => o.key));
  const created = await handle(
    await webhook('installation', installationPayload('created')),
    env,
    deps(),
  );
  expect(created.status).toBe(202);
  key = await issueKey(env.DB);
});

describe('POST /v0.1/check', () => {
  it('returns a signed record that verifies offline, and stores it for 90 days', async () => {
    const response = await handle(
      checkRequest(key, { repository: REPO, pullRequest: PR, report: scenarioReport() }),
      emulated.env,
      deps(),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, string>;
    expect(body.verdict).toBe('pass');
    const record = parseStrictJson(body.record as string);
    expect(canonicalize(record)).toBe(body.record);
    expect(verifyRecord(record).problems).toEqual([]);
    const p = (record as { predicate: Record<string, JsonValue> }).predicate;
    expect(p.assurance).toMatchObject({ status: 'signed', issuer: 'dunstan-hosted@barglabs.ai' });
    expect(p.report).toMatchObject({ source: { kind: 'api', locator: 'POST /v0.1/check#report' } });
    const signature = await verifySsh(
      utf8.encode(body.record as string),
      body.signature as string,
      'dunstan-record',
    );
    expect(signature.ok).toBe(true);
    expect(body.claimsTable).toContain('pass');
    // R2 stamps the object's `uploaded` with its own clock, not deps.now(): the expiry is 90 days on
    // from that instant, the one GET /v0.1/records/:id answers below (#215).
    const listed = (await emulated.env.RECORDS.list({ prefix: 'records/' })).objects;
    expect(listed).toHaveLength(1);
    const uploaded = (listed[0] as { uploaded: Date }).uploaded;
    expect(body.expiresAt).toBe(new Date(uploaded.getTime() + 90 * 86_400_000).toISOString());
    expect(body.rerun).toMatchObject({
      file: `dunstan-example-org-example-repo-${PR}.json`,
      offline: `dunstan verify dunstan-example-org-example-repo-${PR}.json --sig dunstan-example-org-example-repo-${PR}.json.sig --allowed-signers record-signers`,
    });

    const fetched = await handle(
      new Request(`https://hosted.test/v0.1/records/${body.id}`, {
        headers: { authorization: `Bearer ${key}` },
      }),
      emulated.env,
      deps(),
    );
    expect(fetched.status).toBe(200);
    const again = (await fetched.json()) as Record<string, string>;
    expect(again.record).toBe(body.record);
    expect(again.signature).toBe(body.signature);
    expect(again.expiresAt).toBe(body.expiresAt);
  });

  it("answers the stored record's expiresAt, from R2's uploaded and not a second clock reading", async () => {
    // A bucket whose put stamps `uploaded` 106 ms before deps.now(), as R2 did for record b1d36d90…
    // (#215): the check answered 18:48:38.988Z and the records read 18:48:38.882Z.
    const uploaded = new Date(NOW.getTime() - 106);
    const env = { ...emulated.env, RECORDS: stampingBucket(uploaded) };
    const response = await handle(
      checkRequest(key, { repository: REPO, pullRequest: PR, report: scenarioReport() }),
      env,
      deps(),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { id: string; expiresAt: string };
    const fetched = await handle(
      new Request(`https://hosted.test/v0.1/records/${body.id}`, {
        headers: { authorization: `Bearer ${key}` },
      }),
      env,
      deps(),
    );
    expect(fetched.status).toBe(200);
    const again = (await fetched.json()) as { expiresAt: string };
    expect(again.expiresAt).toBe('2027-01-02T11:59:59.894Z');
    expect(body.expiresAt).toBe(again.expiresAt);
  });

  it('gives the same record for a posted block as for its embedding as a report', async () => {
    const viaBlock = (await (
      await handle(
        checkRequest(key, { repository: REPO, pullRequest: PR, block: SCENARIO_BLOCK }),
        emulated.env,
        deps(),
      )
    ).json()) as { record: string };
    const viaReport = (await (
      await handle(
        checkRequest(key, {
          repository: REPO,
          pullRequest: PR,
          report: `\`\`\`dunstan-handback\n${canonicalize(SCENARIO_BLOCK)}\n\`\`\`\n`,
          reportSource: 'POST /v0.1/check#block',
        }),
        emulated.env,
        deps(),
      )
    ).json()) as { record: string };
    const strip = (text: string) => {
      const r = JSON.parse(text);
      r.predicate.evidence.sources = [];
      return canonicalize(r);
    };
    expect(strip(viaBlock.record)).toBe(strip(viaReport.record));
  });

  it('with retention 0 returns the record and stores nothing', async () => {
    await emulated.env.DB.prepare(setRetentionSql(INSTALLATION, 0)).run();
    const response = await handle(
      checkRequest(key, { repository: REPO, pullRequest: PR, report: scenarioReport() }),
      emulated.env,
      deps(),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.verdict).toBe('pass');
    expect(body.id).toBeNull();
    expect(body.expiresAt).toBeNull();
    expect(await storedCount()).toBe(0);
  });

  it('refuses a request without a valid key, with no verdict', async () => {
    const response = await handle(
      checkRequest(`dunstan_${'x'.repeat(43)}`, { repository: REPO, pullRequest: PR, report: '' }),
      emulated.env,
      deps(),
    );
    expect(response.status).toBe(401);
    expect(await response.json()).not.toHaveProperty('verdict');
  });

  // Acceptance (iii): a pull request the installation cannot read is an error, never a verdict.
  for (const [status, expected] of [
    [404, 404],
    [403, 403],
    [500, 502],
  ] as const) {
    it(`answers ${expected}, with no record stored, when the pull request read answers ${status}`, async () => {
      const answers = recordedGitHub();
      answers.set(`GET /repos/${REPO}/pulls/${PR}`, { status, body: recorded('not-found') });
      const response = await handle(
        checkRequest(key, { repository: REPO, pullRequest: PR, report: scenarioReport() }),
        emulated.env,
        deps(answers),
      );
      expect(response.status).toBe(expected);
      const body = (await response.json()) as Record<string, unknown>;
      expect(body).not.toHaveProperty('verdict');
      expect(body).not.toHaveProperty('record');
      expect(await storedCount()).toBe(0);
    });
  }

  it('answers 404 when the repository is not in the installation (the token request is refused)', async () => {
    const answers = recordedGitHub();
    answers.set(`POST /app/installations/${INSTALLATION}/access_tokens`, {
      status: 422,
      body: '{"message":"There is at least one repository that does not exist or is not accessible to the parent installation."}',
    });
    const response = await handle(
      checkRequest(key, { repository: REPO, pullRequest: PR, report: scenarioReport() }),
      emulated.env,
      deps(answers),
    );
    expect(response.status).toBe(404);
    expect(await storedCount()).toBe(0);
  });

  it('answers 404 for a repository of another account without asking GitHub', async () => {
    const d = deps();
    const response = await handle(
      checkRequest(key, { repository: 'other-org/example-repo', pullRequest: PR, report: '' }),
      emulated.env,
      d,
    );
    expect(response.status).toBe(404);
    expect(d.requests).toEqual([]);
  });

  for (const [name, body] of [
    ['both block and report', { repository: REPO, pullRequest: PR, report: '', block: {} }],
    ['neither block nor report', { repository: REPO, pullRequest: PR }],
    ['a bad repository', { repository: 'nope', pullRequest: PR, report: '' }],
    ['a repository named ..', { repository: 'example-org/..', pullRequest: PR, report: '' }],
    ['a bad pull request', { repository: REPO, pullRequest: 0, report: '' }],
    ['an unknown member', { repository: REPO, pullRequest: PR, report: '', extra: 1 }],
  ] as const) {
    it(`answers 400 for ${name}`, async () => {
      const response = await handle(checkRequest(key, body), emulated.env, deps());
      expect(response.status).toBe(400);
    });
  }

  it('answers 400 for a body with a duplicate member', async () => {
    const request = new Request('https://hosted.test/v0.1/check', {
      method: 'POST',
      headers: { authorization: `Bearer ${key}` },
      body: `{"repository":"${REPO}","repository":"${REPO}","pullRequest":${PR},"report":""}`,
    });
    expect((await handle(request, emulated.env, deps())).status).toBe(400);
  });

  // A body may carry session logs up to 16 MiB (session-logs.test.ts); without them the limit is
  // still 1 MiB, with the same answer as before session logs.
  function streamed(chunks: number) {
    const chunk = new TextEncoder().encode('x'.repeat(64 * 1024));
    const counter = { sent: 0 };
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (counter.sent++ < chunks) controller.enqueue(chunk);
        else controller.close();
      },
    });
    const request = new Request('https://hosted.test/v0.1/check', {
      method: 'POST',
      headers: { authorization: `Bearer ${key}` },
      body,
      duplex: 'half',
    } as RequestInit);
    return { request, counter };
  }

  it('answers 413 for a streamed body over 1 MiB, without a length, with the 1 MiB message', async () => {
    const { request } = streamed(20);
    const response = await handle(request, emulated.env, deps());
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({
      error: { code: 'too_large', message: 'the body is over 1048576 bytes' },
    });
  });

  it('stops reading a streamed body once it is past 16 MiB', async () => {
    const { request, counter } = streamed(16 * 20);
    expect((await handle(request, emulated.env, deps())).status).toBe(413);
    expect(counter.sent).toBeLessThan(16 * 20);
  });

  it('answers a 1.5 MiB body without session logs with 413 and the message it always had', async () => {
    const d = deps();
    const response = await handle(
      checkRequest(key, { repository: REPO, pullRequest: PR, report: 'x'.repeat(1.5 * MiB) }),
      emulated.env,
      d,
    );
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({
      error: { code: 'too_large', message: 'the body is over 1048576 bytes' },
    });
    expect(d.requests).toEqual([]);
    expect(await storedCount()).toBe(0);
  });

  it('answers a body over 16 MiB without session logs with 413 naming the 16 MiB read limit', async () => {
    // Above the read limit with session logs, the body is refused before it is parsed, so whether
    // it carries logs is never known: the message names the read limit, not 1 MiB.
    const d = deps();
    const response = await handle(
      checkRequest(key, { repository: REPO, pullRequest: PR, report: 'x'.repeat(16 * MiB + 1) }),
      emulated.env,
      d,
    );
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({
      error: { code: 'too_large', message: 'the body is over 16777216 bytes' },
    });
    expect(d.requests).toEqual([]);
    expect(await storedCount()).toBe(0);
  });

  it('stores nothing and returns no verdict when the App is uninstalled during the check', async () => {
    const response = await handle(
      checkRequest(key, { repository: REPO, pullRequest: PR, report: scenarioReport() }),
      emulated.env,
      {
        ...deps(),
        readers: (client) => {
          const real = githubReaders(client);
          return {
            pullRequest: async (repository, number) => {
              await emulated.env.DB.prepare('UPDATE installations SET deleting = 1').run();
              return real.pullRequest(repository, number);
            },
            evidence: real.evidence,
            pathObjects: real.pathObjects,
          };
        },
      },
    );
    expect(response.status).toBe(403);
    expect(await response.json()).not.toHaveProperty('verdict');
    expect(await storedCount()).toBe(0);
  });

  it('stores nothing and returns no verdict when the pull request moves on both runs', async () => {
    const response = await handle(
      checkRequest(key, { repository: REPO, pullRequest: PR, report: scenarioReport() }),
      emulated.env,
      {
        ...deps(),
        readers: (client) => {
          const real = githubReaders(client);
          let reads = 0;
          return {
            ...real,
            // Every read answers another head.
            pullRequest: async (repository, number, options) => {
              const pr = await real.pullRequest(repository, number, options);
              const head = String(++reads % 10).repeat(40);
              return { ...pr, evidence: { ...pr.evidence, headSha: head } };
            },
          };
        },
      },
    );
    expect(response.status).toBe(409);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).not.toHaveProperty('verdict');
    expect(JSON.stringify(body)).toContain('pull_request_moved');
    expect(await storedCount()).toBe(0);
  });

  // 10AI: the Worker's isolate has about 128 MB, so its client reads an artifact archive against a
  // budget below the CLI's (72 MiB) and inflates no entry past a limit below the CLI's (64 MiB). An
  // archive over the Worker's budget is cancelled near it and recorded unreadable.
  it("reads an artifact archive against the Worker's budget, below the CLI's", async () => {
    const ZIP = `/repos/${REPO}/actions/artifacts/9/zip`;
    const archive = countingBody([40 * MiB]);
    const d = deps();
    const network = d.network;
    d.network = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === `https://api.github.com${ZIP}`) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://productionresultssa1.blob.core.windows.net/a?sig=x' },
        });
      }
      if (url.startsWith('https://productionresultssa1.blob.core.windows.net/')) {
        return new Response(archive.stream);
      }
      return network(input, init);
    }) as typeof fetch;
    let worker: GitHubClient | undefined;
    const response = await handle(
      checkRequest(key, { repository: REPO, pullRequest: PR, report: scenarioReport() }),
      emulated.env,
      {
        ...d,
        readers: (client) => {
          worker = client;
          return githubReaders(client);
        },
      },
    );
    expect(response.status).toBe(200);
    const client = worker as GitHubClient;
    const read = await client.read('artifact', ZIP, { json: false, locatorSuffix: '#r.xml' });
    expect([read.ok, read.status, read.ok ? null : read.error]).toEqual([false, 200, 'parse']);
    expect(archive.pulled).toBeLessThanOrEqual(WORKER_ARCHIVE_BUDGET + MiB);
    expect(archive.cancelled).toBe(true);
    expect(client.sources.get(`GET ${ZIP}#r.xml`)).toMatchObject({
      kind: 'artifact',
      sha256: sha256Hex(new Uint8Array()),
      error: 'parse',
    });
    expect(client.maxArchiveBytes).toBe(WORKER_ARCHIVE_BUDGET);
    expect(client.maxEntryBytes).toBe(WORKER_ENTRY_LIMIT);
  });
});

describe('GET /v0.1/records/:id', () => {
  it('does not serve a record past retention, and deletes it', async () => {
    const stored = (await (
      await handle(
        checkRequest(key, { repository: REPO, pullRequest: PR, report: scenarioReport() }),
        emulated.env,
        deps(),
      )
    ).json()) as { id: string };
    expect(await storedCount()).toBe(1);
    const later = { ...deps(), now: () => new Date(Date.now() + 91 * 86_400_000) };
    const response = await handle(
      new Request(`https://hosted.test/v0.1/records/${stored.id}`, {
        headers: { authorization: `Bearer ${key}` },
      }),
      emulated.env,
      later,
    );
    expect(response.status).toBe(404);
    expect(await storedCount()).toBe(0);
  });

  it('does not serve another installation a record', async () => {
    const stored = (await (
      await handle(
        checkRequest(key, { repository: REPO, pullRequest: PR, report: scenarioReport() }),
        emulated.env,
        deps(),
      )
    ).json()) as { id: string };
    await handle(
      await webhook('installation', installationPayload('created', 2)),
      emulated.env,
      deps(),
    );
    const other = await issueKey(emulated.env.DB, 2);
    const response = await handle(
      new Request(`https://hosted.test/v0.1/records/${stored.id}`, {
        headers: { authorization: `Bearer ${other}` },
      }),
      emulated.env,
      deps(),
    );
    expect(response.status).toBe(404);
  });
});

describe('GET /v0.1/health', () => {
  it('reports the checker and the spec version', async () => {
    const response = await handle(
      new Request('https://hosted.test/v0.1/health'),
      emulated.env,
      deps(),
    );
    expect(await response.json()).toEqual({ status: 'ok', checker: CHECKER, spec: '0.1.14' });
  });
});
