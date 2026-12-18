# The hosted tier

An optional API beside the local tools. You send a coding agent's completion report (or just its
`dunstan-handback` block) and name a pull request; Barg Labs' read-only GitHub App reads that pull
request's metadata; the same checker as `dunstan check` checks each claim; and you get back a signed
record you can re-run on your own machine for the same verdict.

It is opt-in, per installation of the App. The CLI, the GitHub Action and the MCP self-check do not
use it and do not need it: nothing leaves your runner unless you call this API. Dunstan returns
evidence, not a gate: the hosted tier writes no check run and comments on nothing. Your own Action
or gate decides what blocks.

**Controller: Barg Labs Inc.** (British Columbia, Canada). UK representative: Barg Labs Ltd
(England and Wales, 17501363). Privacy notice: <https://www.barglabs.ai/privacy/dunstan-hosted>;
terms: <https://www.barglabs.ai/terms/dunstan-hosted>.

## Getting a key

There is no self-serve sign-up yet. Install the App on the account that owns the repository
(<https://github.com/apps/darz-by-barg-labs>), then email team@barglabs.ai with the subject
"Dunstan hosted key", naming that account. Barg Labs issues one key per installation; it is shown to
you once and stored only as its SHA-256. The base URL comes with the key.

A key Barg Labs issues by hand with an expiry stops working at that expiry. Records already stored
with it follow your installation's retention, as below; they are not deleted when the key expires.

## Plans

Each installation has a plan. A trial key works for one repository with no monthly limit for 30
days; at the end of the trial the same key carries on, on Free, without expiring.

| Plan | Repositories | Changes a month |
| --- | --- | --- |
| Trial, 30 days | one | no limit |
| Free | one | 20 |
| Pro, Team, Regulated | every repository in the installation | as your order or subscription says; the check is not stopped |

An installation set up before plans, with a key Barg Labs issued, keeps working as it did until its
plan is changed: none of the selection or limits below apply to it.

**Which pull requests get a record.** The service decides from what the pull request itself shows,
whatever your workflow sends. A pull request is checked when at least one of these holds: (A) its
author is on the service's agent-account list (when one is configured; until then A is not read);
(B) its description has a line a coding tool writes, such as
`Generated with [Claude Code]` or `Co-authored-by: Claude`; (C) its description has a
`dunstan-handback` block; (D) it carries the label `darz:check` (also `darz-check`, `ai-generated`
or `agent-pr`). HTML comments in the description are ignored, so a pull request template's prompts
do not count. A label `do not check` (or `darz:do-not-check`) set before the merge overrides all
four: no record is made and nothing is counted. A record made before the label was added still
counts if the pull request merges. Commit messages are not read yet.

**What counts.** One change is one merged pull request with at least one record that checked a
claim, counted once in the UTC month of its merge, however many records it has. A record that
checked no claim (no block) is free.

**The Free limit.** A pull request takes one of the month's 20 slots from its first claim check. It
holds that slot until its merge is read, across months and even while closed (it can be reopened);
once merged it counts in the month of its merge. A pull request that already holds a slot can be
checked again without taking another. When the slots are full the service reads the held pull
requests' merge state from GitHub before refusing, so one that merged in an earlier month frees its
slot.

## What is read

For the one pull request named in a request, and nothing else, the App reads:

| What | GitHub route |
| --- | --- |
| The pull request: state, merged, merge time, head and merge commit ids, changed-file count | `GET /repos/{o}/{r}/pulls/{n}` |
| The changed-file paths and statuses | `GET /repos/{o}/{r}/pulls/{n}/files` |
| The issues the pull request closes | GraphQL `closingIssuesReferences` (one fixed query) |
| For a `closes` target that exists and is not among those: whether it is an issue or a pull request, its state, and the closer (a pull request or a commit id) and time of each of its ClosedEvents; and the pull request's base branch, the repository's default branch and the pull request's commit ids (spec 0.1.4) | GraphQL `issueOrPullRequest { timelineItems(itemTypes: [CLOSED_EVENT]) }` and `pullRequest { baseRefName commits }` (two fixed queries) |
| Whether a cited issue exists, and whether its repository is readable; for an issue transferred to another repository, the identity GitHub answers with (spec 0.1.3) | `GET /repos/{o}/{r}/issues/{n}`, `GET /repos/{o}/{r}`; the issue read's redirect only to `GET /repositories/{id}/issues/{n}` or `GET /repos/{o}/{r}/issues/{n}` |
| Whether a cited commit exists, and is reachable from the head | `GET /repos/{o}/{r}/git/commits/{sha}`, `GET /repos/{o}/{r}/compare/{a}...{b}` |
| Check runs at the declared head | `GET /repos/{o}/{r}/commits/{sha}/check-runs` |
| The workflow run of each check run's suite (spec 0.1.4, amended 2026-10-13): ids, paths, attempts, and (spec 0.1.5) workflow names | `GET /repos/{o}/{r}/actions/runs?head_sha={sha}` |
| A named JUnit test-report artifact: element counts only | Actions workflow runs, jobs, artifacts, artifact download |
| Deployments to the declared environment, and their statuses | `GET /repos/{o}/{r}/deployments`, `.../statuses` |
| For an advisory only, whether a path a file claim names is a file, a directory or nothing at the head: the object's type, never its content (comparison 0.3.0; the endpoint asks for no advisories today) | GraphQL `object(expression: "<head>:<path>") { __typename }` (one fixed query) |

It reads only what the block declares (spec section 6): a block with no `checks` reads no check runs.
The full list is the allowlist in [`hosted/src/transport.ts`](../hosted/src/transport.ts); every
request the Worker makes is checked against it before it is sent, and a request that matches no
entry is refused. Two redirects are followed, and no other: an artifact download's, to Actions
storage, without the token; and an issue read's, which GitHub sends for an issue transferred to
another repository, only to another issue on the API, written in full with no query.

### Artifact size

A JUnit artifact is downloaded whole, because a ZIP archive's directory is at its end, and its report
is then inflated and counted. The Worker runs in an isolate with about 128 MB of memory, so it reads
an artifact against lower budgets than `dunstan check` and the Action:

| | Worker | `dunstan check`, the Action |
| --- | --- | --- |
| The archive | 24 MiB | 72 MiB |
| The report inflated from it | 16 MiB | 64 MiB |

While a report is counted the Worker holds the archive, the inflated report and the report as text
(up to two bytes a character), and the inflate briefly holds its output twice: at most 24 + 16 + 32
MiB, with 16 MiB more during the inflate, which leaves the Worker room for the rest of the request.
The CLI's 64 MiB limit alone would be half the isolate. The report's limit is the one that matters
(a report deflates well, so a small archive can inflate to it); the archive has 8 MiB beside the
report for the directory and the small files an artifact carries with it, as the CLI's does.

An archive or a report over the Worker's budget is read no further, the source is recorded as
unreadable, and a test claim that needs it is `unverifiable`; the record says so, and `dunstan
verify` recomputes the same verdict. `dunstan check` on the same pull request reads up to its own
budgets. To stay under the Worker's, upload the report as an artifact of its own.

### Contents: read

The App holds **Contents: read**, which GitHub grants as read access to code. GitHub requires it for
the two commit routes above, and for the type of the object at a path. Dunstan uses it only for
those: to check that a commit the report cites exists and is reachable from the pull request's head,
and, for an advisory, whether a path is a file, a directory or nothing there.

Dunstan never requests file contents. The allowlist refuses, before the request is made, every blob,
tree, `contents/`, readme, archive, tarball, zipball and raw-content route, any media type other than
`application/vnd.github+json` (so a pull request cannot be read as its diff), and any GraphQL query
other than the four fixed queries: closing references, a target's close events, the pull request's
base and commits, and the object's type at a path, whose expression must be a full commit id and a
repository path. `hosted/test/transport.test.ts` proves
each of those is refused, and that the allowlist is the only path from the hosted code to the
network; `hosted/test/privacy.test.ts` proves that nothing of the path query's answer but the type
reaches a record.

Two answers GitHub gives on the admitted routes carry more than Dunstan reads, and you should know
it: the compare answer includes the commits' messages, their author and committer names and emails,
and the diff of each changed file; the git commit answer includes its message and author and
committer names and emails. The Worker reads `behind_by` from the first and existence from the
second. It keeps none of the rest: the record holds the SHA-256 of each response body as received,
never the body. `hosted/test/privacy.test.ts` proves no name, email, patch or message reaches a
record, a stored object or a response. Running the check yourself (`dunstan check`, the Action)
avoids the App altogether.

The App asks for no write permission of any kind, subscribes to no events, and requests every
installation token for the named repository only, with the same read permissions.

## What is kept, and for how long

| Kept | Where | For how long |
| --- | --- | --- |
| The signed record and its signature | R2, in the EU jurisdiction | Your installation's retention: 90 days by default, down to 0 |
| Your installation: its id, the account login, its retention | D1 | Until you uninstall the App |
| Your API keys, as SHA-256 hashes, each with its expiry and the repository it is for, if any | D1 | Until it expires, is revoked, or you uninstall the App |
| Your installation's plan and trial end | D1 | Until you uninstall the App |
| The usage ledger: for each pull request the service made a record for, its repository and number, the first and last record ids and how many records, whether any checked a claim, which selection signals were read and which matched, and its merge time once read | D1 | Until you uninstall the App, whatever your retention, since usage and the Free limit are counted from it |
| Request logs: one line for a request that failed inside the Worker (the error's type and where in the code it was thrown, never its message), and one line of counts for each daily sweep | Cloudflare (Workers Logs) | 7 days |

A record carries the block (your claims), the repository and pull request numbers, the changed-file
paths, check and workflow names, deployment environment names, commit ids, and the SHA-256 of each
GitHub answer. It carries no file contents and no report text: the report's SHA-256 only. Commit
author names and emails never enter it. A GitHub login can appear only where the block itself names
one.

- **Retention 0** returns the record and stores nothing.
- **Expiry.** A record past its installation's retention is never served, the daily sweep deletes
  it, and a lifecycle rule on the bucket deletes anything older than 90 days whatever the Worker
  does. Lowering the retention applies to records already stored.
- **Uninstall.** When you uninstall the App, GitHub sends `installation.deleted` and the Worker
  deletes your keys and every stored record at once. If that delivery never arrives or the deletion
  is interrupted, the daily sweep (which also asks GitHub whether each installation still exists)
  finishes it. Stated window: **within 24 hours of the uninstall**.

Request logs hold no API key, no report, no record, no request or response body and no repository
content. Cloudflare's per-request invocation logs, which describe each request and response, are
turned off (`invocation_logs = false` in `hosted/wrangler.toml`), and so are traces. The Worker's two
log lines are held to their form by `hosted/test/logging.test.ts`. Cloudflare keeps Workers Logs
for 7 days (<https://developers.cloudflare.com/workers/observability/logs/workers-logs/#limits>).

To change your retention, ask Barg Labs; the operator sets it (`hosted/scripts/set-retention.ts`).

## The API

Base URL: given with your API key. Every request but `health` and the webhook carries
`Authorization: Bearer <key>`. Keys are issued per installation by Barg Labs (there is no self-serve
sign-up yet), shown once, and stored only as their SHA-256.

### `POST /v0.1/check`

```json
{
  "repository": "example-org/example-repo",
  "pullRequest": 1347,
  "report": "... the agent's report, with its dunstan-handback block ...",
  "reportSource": "runner job 812"
}
```

Send exactly one of `report` (the report text, read exactly as `dunstan check --report-file` reads a
file) and `block` (the handback block as JSON; it is checked as the report
```` ```dunstan-handback\n<the block's JCS bytes>\n```\n ````). `reportSource` is your own name for
where the report came from; it becomes the record's `report.source.locator`, with kind `api`.

The answer, `200`, for a pull request that was checked:

```json
{
  "status": "checked",
  "verdict": "pass",
  "claimsTable": "...the claims table dunstan check prints...",
  "record": "{\"_type\":\"https://in-toto.io/Statement/v1\",...}",
  "signature": "-----BEGIN SSH SIGNATURE-----\n...",
  "rerun": {
    "file": "dunstan-example-org-example-repo-1347.json",
    "save": "jq -j .record response.json > dunstan-example-org-example-repo-1347.json && ...",
    "offline": "dunstan verify dunstan-example-org-example-repo-1347.json --sig ... --allowed-signers record-signers",
    "online": "dunstan rerun dunstan-example-org-example-repo-1347.json"
  },
  "id": "<SHA-256 of the record bytes>",
  "expiresAt": "2027-01-02T12:00:00.000Z"
}
```

`record` is the signed record's exact bytes (its JCS form, spec section 11), as a string; save it
byte for byte. `id` and `expiresAt` are `null` when your retention is 0.

For a pull request the service does not check (see [Plans](#plans)), the answer is also `200`, with
no verdict and no record, and nothing is counted:

```json
{
  "status": "skipped",
  "reason": "no_selection_signal",
  "signals": [],
  "signalsRead": ["tool_signature_body", "handback_block", "customer_label"]
}
```

`reason` is `excluded` (the `do not check` label) or `no_selection_signal`. `signalsRead` lists the
signals read and `signals` those that matched. A workflow that makes this call a required check
should treat `skipped` as its own outcome, neither a pass nor a failure, and branch on `status`
before it reads `verdict`.

Errors are HTTP errors, `{"error": {"code", "message"}}`, and never carry a verdict or a record:
`400` a malformed request, `401` no valid key (`unauthorized`) or a key that has expired
(`key_expired`), `402` the Free limit is reached (`allowance_exhausted`, below) or a key that names
no repository on Free or the trial (`repository_required_on_free`), `403` the installation cannot
be used, or the key is for another repository (`key_not_for_repository`; owner and name are
compared without regard to case; on a paid plan a key works for every repository in the
installation), `404` a repository or pull request the installation cannot read, `409` a pull
request that moved while it was checked and again when checked once more (`pull_request_moved`,
spec section 6) or another check holding this pull request or the last free slot
(`check_in_progress`; try again shortly), `413` a body over 1 MiB, `502` GitHub did not answer,
`503` GitHub did not answer a read the plan needs (`selection_unavailable`,
`meter_reconciliation_unavailable`) or the check outlasted its slot (`check_lease_lost`); try again,
`500` anything else.

At the Free limit the check is not run and the answer says so; it is never a pass:

```json
{
  "error": {
    "code": "allowance_exhausted",
    "message": "hosted check not run: allowance exhausted",
    "plan": "free",
    "limit": 20,
    "used": 19,
    "held": 1,
    "billingMonth": "2026-12"
  }
}
```

`used` is the pull requests merged this month and `held` those checked with no merge yet. If the
hosted check is a required check, merges wait until a slot is free or the plan changes.

### `GET /v0.1/records/:id`

A stored record, within retention, for the installation the key belongs to:
`{id, record, signature, rerun, expiresAt}`. A key for one repository reads that repository's
records only, unless the installation is on a paid plan; any other answers `404`. An expired key gets `401` `key_expired` here too.

### `GET /v0.1/health`

`{"status": "ok", "checker": {"name", "version", "digest": {"sha256"}}, "spec"}`. `spec` is the
specification version the running checker implements: `SPEC_VERSION` in `src/spec/constants.ts` at
the deployed commit. The digest
is the SHA-256 of the Worker bundle that is running (`hosted/dist/checker.mjs`, built by
`pnpm build:hosted`); it is the `checker.digest` every hosted record carries. The build is
deterministic: check out the commit, run `pnpm install --frozen-lockfile && pnpm build:hosted`, and
compare.

## Re-running a hosted record locally

A hosted record is the same record `dunstan check` writes, signed. A hosted verdict that differs
from the local one on the same record is a defect.

```sh
curl -sS https://<hosted>/v0.1/check -H "authorization: Bearer $DUNSTAN_KEY" \
  -H 'content-type: application/json' -d @request.json > response.json
jq -j .record response.json > record.json
jq -j .signature response.json > record.json.sig
curl -sSO https://raw.githubusercontent.com/BargLabs/dunstan/main/docs/security/record-signers

# Offline, no network: recompute claims, verdict and digests, and check the signature.
dunstan verify record.json --sig record.json.sig --allowed-signers record-signers

# Online, with your own GITHUB_TOKEN: re-read the evidence and report what changed.
dunstan rerun record.json
```

`dunstan verify` needs the `dunstan` version the record names (`predicate.checker.version`) and
`ssh-keygen`; it makes no network call. The signature says Barg Labs issued the record; re-running
it is what checks the verdict. The signing key is listed in
[`docs/security/record-signers`](security/record-signers), and a revoked key would be listed in
[`docs/security/record-revocations`](security/record-revocations) (empty; pass it to
`ssh-keygen -Y verify -r` when you verify by hand).

## Legal texts

Counsel writes these; they are not drafted here.

- **Privacy notice:** _[PLACEHOLDER: privacy notice, written by counsel (UK GDPR, PIPEDA)]_
- **Data processing agreement:** _[PLACEHOLDER: DPA template, written by counsel]_
- **Subprocessors:** _[PLACEHOLDER: subprocessor list, written by counsel]_
- **Deletion route** (beyond uninstalling the App): _[PLACEHOLDER: deletion request route, written by counsel]_

## Operating it

The Worker lives in [`hosted/`](../hosted/). Creating the GitHub App, the Cloudflare resources and
the secrets, and every deploy, are the operator's: [`docs/runbooks/hosted-provisioning.md`](runbooks/hosted-provisioning.md).
