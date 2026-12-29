# The hosted tier

To send a Claude Code session, run this in the repository once the pull request is open and pushed:

```sh
DUNSTAN_KEY=... npx -y dunstan send
```

It finds the pull request and the sessions Claude Code kept for this repository, trims each one on
your machine, prints what will be sent, posts one request and prints the verdict. What leaves the
machine is the repository and pull request, the pull request's description (or one fixed sentence
that claims nothing), and for each session a log of its tool events: no prompt, answer, thinking,
file content, tool output, command text or path outside the repository. `dunstan send --dry-run`
prints exactly that and sends nothing. More in [Sending a Claude Code session](#sending-a-claude-code-session);
the API it calls is below.

An optional API beside the local tools. You send a coding agent's completion report (or just its
`dunstan-handback` block) and name a pull request; Barg Labs' read-only GitHub App reads that pull
request's metadata; the same checker as `dunstan check` checks each claim; and you get back a signed
record you can re-run on your own machine for the same verdict.

It is opt-in, per installation of the App. The CLI, the GitHub Action and the MCP self-check do not
use it and do not need it: nothing leaves your runner unless you call this API, which only
`dunstan send` does, and the Claude Code plugin once its two sending settings are filled in
([Without typing it](#without-typing-it)). An administrator can also have the service make a record of each merged pull
request by itself ([Automatic records](#automatic-records)); that is off until they turn it on. Dunstan returns
evidence, not a gate: the hosted tier writes no check run and comments on nothing. Your own Action
or gate decides what blocks.

**Controller: Barg Labs Inc.** (British Columbia, Canada). UK representative: Barg Labs Ltd
(England and Wales, 17501363). Privacy notice: <https://www.barglabs.ai/privacy/dunstan-hosted>;
terms: <https://www.barglabs.ai/terms/dunstan-hosted>.

## Getting a key

There is no self-serve sign-up yet. Install the App on the account that owns the repository
(<https://github.com/apps/cejel-by-barg-labs>), then email team@barglabs.ai with the subject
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
| Pro, Team, Regulated | every repository in the installation; each key works for the ones you choose for it | as your order or subscription says; the check is not stopped |

An installation set up before plans, with a key Barg Labs issued, keeps working as it did until its
plan is changed: none of the selection or limits below apply to it.

**Which pull requests get a record.** The service decides from what the pull request itself shows,
whatever your workflow sends. A pull request is checked when at least one of these holds: (A) its
author is on the service's agent-account list; (B) its description has a line a coding tool writes, such as
`Generated with [Claude Code]` or `Co-authored-by: Claude`; (C) its description has a
`dunstan-handback` block; (D) it carries the label `darz:check` (also `darz-check`, `ai-generated`
or `agent-pr`); (E) the request sends session logs and at least one of them shows work: it gives a
commit or a written file. A log that gives only commands is not a sign. HTML comments in the
description are ignored, so a pull request template's prompts do not count. A label `do not check`
(or `darz:do-not-check`) set before the merge overrides all five: no record is made and nothing is
counted. A record made before the label was added still counts if the pull request merges. Commit
messages are not read yet.

Sending a log that shows work asks for the check. `dunstan send` sends one, so a pull request with no
other sign is checked, and it then counts towards the month if it merges. Signal E uses the same
rule as "checked a claim" below: one function, `showsWork` in `src/sessionlog/observed.ts`, decides
both. A request with no session logs does not read E: its answer and its ledger row are what they
were before E.

**The agent-account list.** The list A reads is published:
[`hosted/agent-accounts.json`](https://github.com/BargLabs/dunstan/blob/main/hosted/agent-accounts.json)
on `main` in BargLabs/dunstan, a JSON list of GitHub logins, matched without regard to case. The
service reads it by default, from the build it runs. The operator's variable `AGENT_ACCOUNTS`, when
set, overrides it: the service then reads that list instead. An `AGENT_ACCOUNTS` that is set but not
a JSON list of logins leaves A unread; the published list is not used in its place.

**What counts.** One change is one merged pull request with at least one record that checked a
claim, counted once in the UTC month of its merge, however many records it has. A record checked a
claim when it has claim rows from a block, or when it has no block, its verdict came from session
logs (DRAFT, spec D.17.9), and the logs gave at least one commit or written file. A record with no
block and no session logs is free, and so is one whose session logs gave only commands. The test
`hosted/test/meter-checked-claim.test.ts` proves each case. A pull request selected by signal E
alone counts like any other checked pull request: it takes a Free slot from its first claim check,
and at the limit it is refused like any other. `hosted/test/session-log-signal.test.ts` proves it.

**The Free limit.** A pull request takes one of the month's 20 slots from its first claim check. It
holds that slot until its merge is read, across months and even while closed (it can be reopened);
once merged it counts in the month of its merge. A pull request that already holds a slot can be
checked again without taking another. When the slots are full the service reads the held pull
requests' merge state from GitHub before refusing, so one that merged in an earlier month frees its
slot.

## Automatic records

A repository administrator can turn on automatic records in Cejel, the hosted service. From then on
the service makes a signed record of each pull request when it merges, with no command, no workflow
and no key in CI. It is off until someone turns it on, and it is set for each repository:

| Choice | Which merged pull requests get a record |
| --- | --- |
| Agent changes | Those with signal A, B, C or D above |
| Every change | All of them |

A `do not check` label excludes a pull request from both.

- **What is checked.** The pull request's description is the report, as `dunstan check` reads it by
  default. With a `dunstan-handback` block each claim is checked. With none, the record's verdict is
  `unverifiable`, it holds no claims, and it is free: it shows the change was looked at and that
  nothing it claimed could be checked. Session logs stay on the developer's machine, so an automatic
  record never has one; send them with `dunstan send` before the merge. A change that already has a
  record of a checked claim at its merged commit gets no second one.
- **Renames.** The service knows a repository by GitHub's id. A record carries the name the repository
  has when the check runs, and is made only of the pull request and commit GitHub reported as merged.
- **One record a change, at merge.** Pushes and edits before the merge make none, and a pull request
  that never merges makes none. A commit pushed straight to a branch is not a pull request and gets
  none.
- **Plans.** On Pro, Team and Regulated it works for every repository in the installation, whatever
  your keys name. On Free
  and in the trial it works for the repository your key names, and goes on working if that repository
  is renamed after you turn it on. A change with a checked claim takes one of the month's 20 slots
  like any other. At the limit no record is made.
- **When it cannot be made.** If GitHub does not answer, or limits the rate, the check is tried
  again for about five hours. No record is made from part of the evidence while tries are left; the
  last try makes one that says what could not be read. If GitHub's notice of the merge never reaches the service, nothing asks for it again. Either
  way a release certificate lists the change as having no record.

GitHub sends an App's events for every repository it is installed on, so the service also receives
notice of pull requests in repositories where this is off. It checks the notice's signature, and reads
which repository and pull request it is and whether it is a merge. If the service has already checked
that pull request, it adds the time of the merge to the pull request's line in the usage ledger, which
counts it in the month it merged. Otherwise it drops the notice: nothing of it is stored or logged.

## What is read

For the one pull request named in a request, or that [automatic records](#automatic-records) check, the
App reads what is in this table. Two reads concern something else. On Free, at the month's limit, it
reads the state of the pull requests that hold a slot ([The Free limit](#plans)). And once a day it
asks whether each installation still exists.

| What | GitHub route |
| --- | --- |
| The pull request: state, merged, merge time, head and merge commit ids, changed-file count; and its description, author and labels, for the signals that an agent wrote it | `GET /repos/{o}/{r}/pulls/{n}` |
| The changed-file paths and statuses | `GET /repos/{o}/{r}/pulls/{n}/files` |
| The issues the pull request closes | GraphQL `closingIssuesReferences` (one fixed query) |
| For a `closes` target that exists and is not among those: whether it is an issue or a pull request, its state, and the closer (a pull request or a commit id) and time of each of its ClosedEvents; and the pull request's base branch, the repository's default branch and the pull request's commit ids (spec 0.1.4; `baseRefName` and `commits` are also read for session logs in D.17 and valid `dunstan-review` blocks in D.18) | GraphQL `issueOrPullRequest { timelineItems(itemTypes: [CLOSED_EVENT]) }` and `pullRequest { baseRefName commits }` (two fixed queries) |
| Whether a cited issue exists, and whether its repository is readable; for an issue transferred to another repository, the identity GitHub answers with (spec 0.1.3) | `GET /repos/{o}/{r}/issues/{n}`, `GET /repos/{o}/{r}`; the issue read's redirect only to `GET /repositories/{id}/issues/{n}` or `GET /repos/{o}/{r}/issues/{n}` |
| Whether a cited commit exists, and is reachable from the head | `GET /repos/{o}/{r}/git/commits/{sha}`, `GET /repos/{o}/{r}/compare/{a}...{b}` |
| For a pull request with a `dunstan-review` block (DRAFT D.18): each review commit's changed-file paths | `GET /repos/{o}/{r}/commits/{sha}?per_page=100&page={n}` |
| For a pull request with a `dunstan-review` block (DRAFT D.18): the commits and their parents from the handback block's head to the pull request's head | `GET /repos/{o}/{r}/compare/{a}...{b}?per_page=100&page={n}` |
| For a pull request with a `dunstan-review` block (DRAFT D.18): which review-listed paths the agent's own commits (base to handback head) changed | `GET /repos/{o}/{r}/compare/{base}...{head}?per_page=1&page=1` |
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

Session logs posted with a check ([below](#session-logs-draft-020-spec-d17)) are read from the
request body only. The Worker requests nothing for them and never fetches a log's `uri`; the
allowlist above is unchanged (`hosted/test/worker.test.ts`, "checks a pull request with a session
log posted inline, fetching nothing for it"). A log is read by the same extractor as `dunstan check
--session-log` (`src/sessionlog/extract.ts`, unchanged): tool events only, by fixed rules, with no
model, so the hosted record is the one `dunstan check --session-log` writes
(`hosted/test/parity.test.ts`, "hosted parity with dunstan check --session-log").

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
the commit and compare routes above, and for the type of the object at a path. Dunstan uses it only for
those: to check that a commit the report cites exists and is reachable from the pull request's head,
to verify `dunstan-review` commit chains and changed-file paths (DRAFT D.18), and, for an advisory,
whether a path is a file, a directory or nothing there.

Dunstan never requests file contents. The allowlist refuses, before the request is made, every blob,
tree, `contents/`, readme, archive, tarball, zipball and raw-content route, any media type other than
`application/vnd.github+json` (so a pull request cannot be read as its diff), and any GraphQL query
other than the four fixed queries: closing references, a target's close events, the pull request's
base and commits, and the object's type at a path, whose expression must be a full commit id and a
repository path. `hosted/test/transport.test.ts` proves
each of those is refused, and that the allowlist is the only path from the hosted code to the
network; `hosted/test/privacy.test.ts` proves that nothing of the path query's answer but the type
reaches a record.

**GitHub's answers on the admitted routes carry more than Dunstan reads, changed lines of code
included,** and you should know it:

| Answer | What else it carries | What the Worker reads from it |
| --- | --- | --- |
| The list of changed files (`pulls/{n}/files`) | Each file's patch: its changed lines | Paths and statuses |
| Compare | Each changed file's patch; the commits' messages, their author and committer names and emails, and GitHub usernames | `behind_by`, commit SHAs and parents, changed-file paths |
| The REST commit (`commits/{sha}?per_page=100&page={n}`) | Each file's patch; its message, author and committer names and emails, and GitHub usernames | Changed-file paths |
| The git commit | Its message, and author and committer names and emails | That it exists |
| Workflow runs | The run's title, the GitHub usernames of who started it, and the head commit's message, author and committer names and emails | Ids, paths, attempts and names |
| Workflow run jobs | Runner names, step names and labels | Names, attempts, and start and end times |
| Check runs | Each check's own output: a title, a summary and text, which can hold anything the tool wrote | Ids, names, status, conclusions, the check suite, and the name of the App that made it |
| Deployments and their statuses | The creator's GitHub username, a description and a payload | Ids, commits, status and times |
| The pull request, and an issue | Its title and text, and GitHub usernames | What the table above names |

A test-report artifact is downloaded whole, and only the counts in the named report are read. The Worker
keeps none of the rest, except the claims in a handback block, and a username that the block names or
that is part of the repository's name. The record holds the SHA-256 of each response body as received,
never the body. `hosted/test/privacy.test.ts` proves no
name, email, patch or message from the file list, a compare or a commit reaches a record, a stored
object or a response. Running the check
yourself (`dunstan check`, the Action) avoids the App altogether.

The App asks for no write permission of any kind, subscribes to one event (`pull_request`, for
[automatic records](#automatic-records)), and requests every
installation token for the named repository only, with the same read permissions.

## What is kept, and for how long

| Kept | Where | For how long |
| --- | --- | --- |
| The signed record and its signature | R2, in the EU jurisdiction | Your installation's retention: 90 days by default, down to 0 |
| Your installation: its id, the account login, its retention | D1 | Until you uninstall the App |
| Your API keys, as SHA-256 hashes, each with when it was made, its expiry and the repositories it is for, if any | D1 | Until it expires, is revoked, or you uninstall the App |
| Your installation's plan and trial end | D1 | Until you uninstall the App |
| The usage ledger: for each pull request the service made a record for, its repository (name and GitHub id; the name is written `owner/name@id` once another repository has it) and number, the first and last record ids and how many records, whether any checked a claim, which selection signals were read and which matched, its merge time once read, whether it was closed without merging, and when the row was made and last changed | D1 | Until you uninstall the App, whatever your retention, since usage and the Free limit are counted from it |
| Automatic records: each repository they are on for (its id, name, the choice made, and when it was turned on and last changed) | D1 | Until they are turned off or you uninstall the App |
| Automatic records: each merged pull request waiting for its check (repository, number, merged commit, tries), or whose check could not be made, with a short code saying why | D1 | Until the check ends; 90 days when it could not be made; at most until you uninstall the App |
| Request logs: one line for a request that failed inside the Worker (the error's type and where in the code it was thrown, never its message), one line of counts for each daily sweep, and one for each run of automatic checks that had something to do | Cloudflare (Workers Logs) | 7 days |

A record carries the block (your claims), the repository and pull request numbers, the changed-file
paths, check and workflow names, deployment environment names, commit ids, and the SHA-256 of each
GitHub answer. It carries no file contents and no report text: the report's SHA-256 only. Commit
author names and emails never enter it. A GitHub login can appear only where the block itself names
one, or where the repository belongs to a personal account, whose name is in the repository's. For a report
carrying `dunstan-review` blocks (DRAFT D.18), the stored DRAFT 0.2.0 record also
carries the review-block chain and commit/file metadata described under [Review blocks](#review-blocks-draft-020-spec-d18).

A raw session log is never stored, logged or returned: not its bytes, not their base64 form, not
the `sessionLogRoot` value and not the `uri` (of which only the file name in its last path segment
is used, in `rerun`), on a check that succeeds and on a digest mismatch, an unreadable log or a
`413` (`hosted/test/privacy.test.ts`, "what the hosted tier keeps of a session log"; the Worker's
one error line is held to its form with a log in the request by `hosted/test/logging.test.ts`). The
stored record keeps, for each log, its SHA-256, its session id and parent session id, the harness,
agent and model names it gives, each tool event's id, tool name and class (a shell command as its
class and the rule that matched, never the command), each written path relative to the repository
root (a path outside the root as `null`, never its value), the commits it names, and its counts.
It keeps no prompt, no response, no command string and no file contents
(`hosted/test/privacy.test.ts`, "keeps none of it from a check that succeeds, and keeps the
extracted fields"). A log can carry secrets that the person sharing it cannot see, even inside
encrypted reasoning blocks; the hosted tier reads its tool events only, by fixed rules with no
model, and keeps none of its raw bytes, so a secret in its reasoning, its commands or its tool
output reaches no record, answer, stored object or log line (`hosted/test/session-log-secrets.test.ts`,
"keeps none of them in the record, the answer, a stored object, a D1 row or a log line").

- **Retention 0** returns the record and stores no record. The usage ledger is still kept, and no
  automatic records are made.
- **A Cejel release record** keeps its own copy of each claim record it joins until you uninstall the
  App, even after the original has expired.
- **Expiry.** A record past its installation's retention is never served, the daily sweep deletes
  it, and a lifecycle rule on the bucket deletes anything older than 90 days whatever the Worker
  does. Lowering the retention applies to records already stored.
- **Uninstall.** When you uninstall the App, GitHub sends `installation.deleted` and the Worker
  deletes your keys, every stored record and the usage ledger at once. If that delivery never arrives or the deletion
  is interrupted, the daily sweep (which also asks GitHub whether each installation still exists)
  finishes it. Stated window: **within 24 hours of the uninstall**. Cloudflare's automatic
  database backups can still hold deleted installation, key and usage data for up to 30 days. They are
  used only to recover from a failure.

Request logs hold no API key, no report, no record, no request or response body and no repository
content. Cloudflare's per-request invocation logs, which describe each request and response, are
turned off (`invocation_logs = false` in `hosted/wrangler.toml`), and so are traces. The Worker's three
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
byte for byte. `expiresAt` is the stored record's: the instant the store gave it plus your
retention, the same `GET /v0.1/records/:id` answers for that `id` (`hosted/test/api.test.ts`,
"answers the stored record's expiresAt, from R2's uploaded and not a second clock reading"). `id`
and `expiresAt` are `null` when your retention is 0.

#### Review blocks (DRAFT 0.2.0, spec D.18)

When a `report` carries a found `dunstan-handback` block followed by one or more `dunstan-review`
blocks ([spec D.18](../spec/claim-format.md#d18-review-blocks-commits-declared-after-the-handbacks-head)),
`POST /v0.1/check` reads and verifies the review chain exactly as `dunstan check` does
(`hosted/test/parity.test.ts`, "hosted parity with dunstan check on review blocks (DRAFT D.18)").
A request sent as `block` (a JSON object) never reads review blocks (`hosted/test/parity.test.ts`,
"never reads review blocks when the request sends block as an object"), and a request whose report
carries no `dunstan-review` block is answered, stored and counted byte for byte as before
(`hosted/test/no-session-logs.test.ts`).

When review blocks are present, the stored DRAFT 0.2.0 record carries `predicate.reviewChain` (each
review block's `fromCommit`, `headCommit`, `commits` with `sha` and `pushedBy` role, `filesChanged`,
optional `tests`, block SHA-256 or validation error codes, chain outcome and mismatch) and
`predicate.digests.reviewChain`. When every review block is valid, the record also carries
`predicate.evidence.reviewCommits` (the pull request's commit SHAs `pullRequestCommits`, plus the
comparison commits' SHAs, parent SHAs and changed-file paths per review commit) and
`predicate.evidence.agentFiles` (`base`, `head`, `complete` and `listedByReview`, the subset of
review-listed paths the agent's own commits touched); an invalid review block records its errors
under `reviewChain` and makes no review-commit or compare reads (`hosted/test/worker.test.ts`,
"validates and checks dunstan-review blocks on the Workers runtime without runtime compilation"). No
author or committer names, emails or logins, no commit messages, no patches and no report prose
enter the record, stored object, D1 rows, logs or response (`hosted/test/privacy.test.ts`, "what
the hosted tier keeps of review-block reads").

#### Session logs (DRAFT 0.2.0, spec D.17)

A request may also carry a coding agent's session logs, posted inline, and gets the record
`dunstan check --session-log` writes from the same report, logs and evidence:

```json
{
  "repository": "example-org/example-repo",
  "pullRequest": 1347,
  "report": "... the agent's report ...",
  "sessionLogs": [
    {
      "uri": "https://logs.example.com/runs/812/agentic-session-log.json",
      "sha256": "<SHA-256 of the log file's bytes, 64 lowercase hex>",
      "bytes": "<the log file's bytes, standard base64 with padding>"
    }
  ],
  "sessionLogRoot": "/home/dev/example-repo"
}
```

A session log can carry secrets that the person sharing it cannot see, including inside encrypted
reasoning blocks ([arXiv:2608.09867](https://arxiv.org/abs/2608.09867)), so keep your logs, at the
place your `uri` names and beside your records, only where your CI artifacts or your own storage is
not public, and before you publish one, remove its `thinking`, `redacted_thinking` and
`encrypted_content` blocks and run a secret scan over it.

- `sessionLogs` holds 1 to 8 entries, each exactly `{uri, sha256, bytes}`. `uri` is your name for
  where the log is kept, 1 to 2000 characters; it is never fetched. `sha256` is 64 lowercase hex.
  `bytes` is standard base64 with its padding and nothing else: another alphabet, missing or inner
  padding, bits past the last byte or any whitespace is `400`. Each of these refusals is pinned by
  `hosted/test/session-logs.test.ts` ("each shape refusal is 400 bad_request").
- `sessionLogRoot` is `--session-log-root`: an absolute path, given only with `sessionLogs`, or
  `400`. The record names it as `--session-log-root <root>`, without its value
  (`hosted/test/session-logs.test.ts`, "builds the CLI's re-run arguments").
- A log is at most 4 MiB decoded (`413` `session_log_too_large`). With session logs a body is read
  up to 16 MiB, and besides the logs' `bytes` it holds at most 1 MiB, as a body without them does
  (`413` `too_large`). That 1 MiB is measured on the body in canonical JSON with each `bytes` empty,
  so how a client writes its JSON (`\/` for `/`, `\u` escapes, whitespace) does not change whether
  it fits (`hosted/test/session-logs.test.ts`, "the 1 MiB besides the logs, however the body writes
  its JSON"); a body without session logs over 1 MiB and up to 16 MiB gets the `413` it
  always got, with the same message (`hosted/test/session-logs.test.ts`, "reads a body of up to 16
  MiB with logs" and "answers a body over 1 MiB besides its logs with 413"; `hosted/test/api.test.ts`,
  "answers a 1.5 MiB body without session logs with 413"). A body over 16 MiB is refused before it
  is read as JSON, so its `413` names the 16 MiB limit, with or without logs
  (`hosted/test/api.test.ts`, "answers a body over 16 MiB without session logs with 413").
- The checks run in this order, before GitHub is read and before selection: each entry's shape,
  each log's decoded size, its SHA-256 against `sha256` (`400` `session_log_digest_mismatch`,
  naming the entry's index and nothing of its bytes), then the extractor (`400`
  `session_log_unreadable`, with the index and the extractor's message, such as a log with no
  `timeline` array, which is refused and never read as an empty session). A refused request gets no
  verdict, no record, no ledger row and no slot (`hosted/test/session-logs.test.ts`, "size, digest
  and the extractor, in that order" and "answers a digest mismatch with no GitHub read, no ledger
  row, no lease and no stored object").
- `rerun` then also holds `sessionLogs`: the file names, in order, to keep the logs under beside the
  record for `dunstan rerun`, and `rerun.online` is the record's own re-run command, which names
  them. A log's name is the last path segment of its `uri` when that segment is 1 to 100 of
  `A-Z a-z 0-9 . _ -` (never a query, a host or a directory), else `session-log-<n>.json`, counting
  from 1; so is a name an earlier log already took, case ignored, as a case-insensitive disk
  compares names (`hosted/test/session-logs.test.ts`, "a log's local name and the re-run
  arguments"). `GET /v0.1/records/:id` answers the same `rerun`
  (`hosted/test/session-logs.test.ts`, "checks a pull request with two linked logs and no block,
  and names the files to keep").
- Observed claims and the comparison with the block are written as `dunstan check --session-log`
  writes them. For a pull request with a block, they are outside the verdict: with a block, the
  verdict, the claim rows and `digests.claims` are the same with or without the logs. For a pull
  request with no block, the verdict comes from the logs, by spec D.17.9's three rules (`fail` when
  a log names a commit the pull request lacks, `pass` when nothing fails and the head is among the
  logs' commits, `unverifiable` otherwise), and a line under the verdict says so; the claim rows
  and `digests.claims` are still the same as without the logs. `hosted/test/parity.test.ts`,
  "hosted parity with dunstan check --session-log", holds both cases. A request without session
  logs is answered, stored and counted byte for byte as before, apart from `expiresAt`, which is
  the stored record's (above) (`hosted/test/no-session-logs.test.ts`).
- With session logs and no block, the pull request's file list is read, once, by the same reader
  and the same allowlisted route as with a block (spec D.17.10), so each write a log records is
  settled against it. Nothing else a block needs is read, and the allowlist is unchanged
  (`hosted/test/parity.test.ts`, "no block and a file list, through the recorded GitHub").

##### Sending a Claude Code session

In the repository, after the pull request is open and pushed:

```sh
DUNSTAN_KEY=... npx -y dunstan send
```

- **The pull request** is `--pr <n>`, or the one the GitHub CLI (`gh pr view`) names for the
  current branch when it is installed and signed in. Otherwise `dunstan send` stops and prints its
  own line with `--pr <number>` to fill in; it never guesses. It also stops, before anything is
  sent, when `HEAD` is on no remote branch, or when `gh` shows that the pull request's head is
  another commit, and says which commit is where.
- **A merged pull request** can be sent too, from its branch. When it was merged with a merge
  commit, the commits are counted from the base as it was before the merge, which `gh` gives;
  without `gh`, name it with `--base '<merge commit>^1'`.
- **The sessions** are the `--from <transcript.jsonl>` files, or else the transcripts Claude Code
  keeps for this repository's root, its subdirectories and its worktrees, under
  `$CLAUDE_CONFIG_DIR/projects` or `~/.claude/projects`. Claude Code names each folder after the
  working directory's path, with every character that is not a letter or digit written as `-`, so
  two directories can share a folder. Only folders that match the repository's paths are listed,
  and no other folder's file is opened. The first working directory a transcript in them
  names decides whose it is: when that is outside the repository, it is read no further and left
  out. A session that started in the repository and later ran something elsewhere is kept, and its
  paths outside the repository are dropped. A repository kept inside this one (a submodule, a
  clone) counts as outside: a session that started in it is left out, and paths in it are dropped.
  When the agent worked in a worktree inside the
  repository that has since been removed, its paths are read relative to that worktree, and the
  output says so. A session is sent when git confirms that it made at least one
  commit on the branch, or when it wrote a file the branch changes, after the commit the
  branch starts from and before the branch's last commit. So a session whose work a person
  committed by hand is sent, and its answer is `unverifiable`: no log names that commit. The reason is printed for each session. At most 8 sessions are sent, those
  that named commits first, newest first. A log over 4 MiB is left out, and so is any log that
  would take the request over 16 MiB. Each one left out is named. When none is found, it says so,
  names the folder it looked in, and prints the `--from` line.
- **Sub-agents.** Claude Code keeps a sub-agent's work in files of its own
  (`<session>/subagents/agent-*.jsonl`). Each file of a session above is read under the same rules,
  and one that made a commit on the branch, or wrote a file it changes, is added to that session's
  log, trimmed the same way. Sub-agents run side by side, so a commit counts as one's only when it
  was made during a command of its own that could make one (`git commit`, `merge`, `rebase`,
  `cherry-pick`, `revert`, `am` or `pull`). The output counts the files added and those left out. A file that would
  take the log over 4 MiB is left out, and the session is still sent. `dunstan session-log`, below,
  reads the one transcript it is given and no sub-agent file.
- **The report** is the pull request's description when `gh` can read it (it is already on
  GitHub, and may hold a `dunstan-handback` block, which is then checked), or else one fixed
  sentence that claims nothing. The output says which was sent.
- **What leaves the machine.** Before the request, it prints each session's id, its writes, its
  commands by class, the outside paths it dropped, the commits it names and the log's size. Each
  log is trimmed in memory by the same converter as `dunstan session-log`. Its `uri` is
  `session-<session id>.json`, so no path of your machine is sent. `--dry-run` prints all of this,
  sends nothing and needs no key. `--save <dir>` also writes the exact logs sent, and the signed
  record and its signature that come back, under the names `rerun` gives. Without `--save`,
  nothing is written to disk.
- **The key** is read from `DUNSTAN_KEY` only. There is no flag, because a flag lands in shell
  history. The key is never printed, not in part and not in an error. Without it, `dunstan send`
  says where to make one (<https://app.cejel.ai>, Keys) and stops. Requests go to
  `https://dunstan.barglabs.ai/v0.1/check` and follow no redirect.
- **The answer.** The verdict comes first, then one sentence for what it means here. For `pass`
  from logs with no block, that sentence says the head commit came from the session, that no
  commit it names is missing, and that test counts and the report's prose were not checked. Then
  comes the record's address on app.cejel.ai, which opens for a person signed in with access to the
  installation, and its expiry. `skipped` is printed as its own outcome, says that nothing
  was checked and why, and exits 2. Each error code above gets one line saying what to do next.
  Exit codes are those of `dunstan check`: 0 pass, 1 fail, 2 unverifiable, and 3 for a stop or an
  error.

`src/cli/send.test.ts` holds each of these. One test checks that no fake secret (in a prompt, a
command, a file's content, a tool output, an outside path or the environment) appears in the raw
request bytes, the printed text or a saved file. Others cover a folder-name collision and an
unrelated project, each stop, each answer and its exit code, and the key in the 401, network
failure and redirect cases. `hosted/test/send.test.ts` posts a made session to the Worker's
handler under the emulator and gets `pass`. Not tested on Windows: the converter maps only
`/`-rooted paths, so written paths would be dropped there.

###### Without typing it

The Claude Code plugin ([`plugins/dunstan/`](../plugins/dunstan/)) can run `dunstan send` for you. It
asks for two settings when you enable it, and sends nothing until both are filled in:

- **Cejel key**: from <https://app.cejel.ai> (Keys). Claude Code keeps it in its credential store.
- **Repositories to send for**: `owner/name`, separated by commas, or `owner/*`. A repository not
  named here is never sent, whatever the key is for. A repository kept inside a named one, such as a
  submodule, counts as another repository.

  That is decided on your machine, once for each session, when the session starts and before any tool
  in it runs: git says which repository the folder it starts in belongs to. The plugin keeps that
  answer in its data folder, as a file named by the session's id. For a repository not named here it
  keeps an empty one. Only a session kept as a named repository's is opened later, so what becomes of
  its folder afterwards changes nothing.

  **What is not sent for that reason, and nothing says so:** a session that started before both
  settings were filled in, before `origin` named the repository as it is named on GitHub now, or when
  git did not answer (it is not installed, it refuses the folder, or it took over 3 seconds); a
  fork of a session, which is what Claude Code makes when a conversation is branched or moved to the
  background; a session whose id was also used in another repository; and a session for which the
  plugin's step at the start was cut off, came late, or could not write in its data folder. Start a
  new session, or type `dunstan send`. A path in a folder
  that is gone is left out too, unless the branch holds the folder, there or in a worktree Claude Code
  made.

  **What it cannot tell:** a sub-agent that worked, or a file written, in a folder inside a named
  repository that held another repository then and no longer shows it. A named repository's own
  session can then carry that path, or that sub-agent's work, if it also matches the branch. When a
  named repository's own session also works in another repository, the paths there are left out, and
  the tool names, ids, times and command kinds of that work are sent with the rest.

Then, each time Claude Code finishes a turn, `dunstan send-hook` runs in a process of its own, and
Claude Code does not wait for it. When the branch has a pull request and its head commit is pushed,
it does what `dunstan send` does, with the same data and the same limits, once for each head commit.
An answer that may change by itself (no network, a check in progress) is tried again after a later
turn, three times at most. When the key was refused, the commit is sent after you change the setting and the next turn ends.
When GitHub does not show the pull request, it says so once and asks again after each turn. When git does not know the remote's default branch, it says
so once.

- **Where the answer is.** Claude Code shows it at your next message, at the end of the next turn or
  when a session starts, whichever is first. It is also one line in `send.log` in the plugin's data
  folder (`~/.claude/plugins/data/`), and the record is on <https://app.cejel.ai>. The key is in none
  of them.
- **The pull request** is the one the GitHub CLI names. Without the CLI, or signed out of it, it is
  the open pull request whose head is this commit, from GitHub's API, read with the plugin's GitHub
  token when you gave one. A private repository needs the CLI or the token.
- **`claude -p`** works the same way: the send goes on after Claude Code exits. In CI, a machine that
  is taken away at once can still cut it short, so there run `dunstan send` as a step.
- **What it does not cover.** Agents other than Claude Code, and a session started outside the
  repository's folder. Not tested on Windows.
- **To stop it**, empty either setting, or take the repository off the list.

`src/cli/send-hook.test.ts` holds each of these but what Claude Code itself does.

###### By hand

A Claude Code transcript is not a session log. Convert it first, on the
machine the agent ran on, in the repository's checkout:

```sh
dunstan session-log --from ~/.claude/projects/<project>/<session>.jsonl --out session.json
```

Then post `session.json` as one `sessionLogs` entry, its bytes in base64 and their SHA-256, with no
`sessionLogRoot`: its paths are already relative to the repository's root. What it holds: the
session id, the harness and model names, each tool's name and event ids and timestamps, each
written path inside the repository, each command's class (`test`, `build`, `lint` or
unclassified) and pattern id, and the commits git confirms the session made (spec D.17.10). It
holds no prompt, answer, thinking, file content, tool output, command text or path outside the
repository. A `pass` from logs shows that the head commit came from the logged session and that no
commit the log names is missing from the pull request; it does not check test counts or the
report's prose.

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
signals read and `signals` those that matched. When the request's session logs show no work (only
commands, say) and the pull request has no other sign, the answer is the same
`no_selection_signal`, and `signalsRead` ends with `session_log`:

```json
{
  "status": "skipped",
  "reason": "no_selection_signal",
  "signals": [],
  "signalsRead": ["agent_account", "tool_signature_body", "handback_block", "customer_label", "session_log"]
}
```

`dunstan send` then says that the session logs it sent named no commit and no written file, and
that the label `darz:check` checks the pull request. A workflow that makes this call a required check
should treat `skipped` as its own outcome, neither a pass nor a failure, and branch on `status`
before it reads `verdict`.

Errors are HTTP errors, `{"error": {"code", "message"}}`, and never carry a verdict or a record:
`400` a malformed request, `401` no valid key (`unauthorized`) or a key that has expired
(`key_expired`), `402` the Free limit is reached (`allowance_exhausted`, below) or a key that names
no repository on Free or the trial (`repository_required_on_free`), `403` the installation cannot
be used, or the key is for another repository (`key_not_for_repository`; owner and name are
compared without regard to case; on a paid plan a key works for the repositories chosen when it was
made, and on Free and the trial for one), `404` a repository or pull request the installation cannot read, `409` a pull
request that moved while it was checked and again when checked once more (`pull_request_moved`,
spec section 6) or another check holding this pull request or the last free slot
(`check_in_progress`; try again shortly), `413` a body over 1 MiB (with session logs, above: a body
over 16 MiB, over 1 MiB besides its logs, or a log over 4 MiB), `502` GitHub did not answer,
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
`{id, record, signature, rerun, expiresAt}`. A key reads the records of the repositories it works for;
any other answers `404`. An expired key gets `401` `key_expired` here too.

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

A record checked with session logs is re-run online with the same log files, under the names
`rerun.sessionLogs` gives, as its `rerun.online` command names them (`--session-log-root` takes the
root again if one was given); offline, `dunstan verify` needs no log
(`hosted/test/parity.test.ts`, "two logs linked by parentSessionId, through the recorded GitHub").
A DRAFT 0.2.0 record with review blocks (D.18) verifies offline with `dunstan verify --sig`
(`hosted/test/parity.test.ts`, "hosted parity with dunstan check on review blocks (DRAFT D.18)");
online `dunstan rerun` for a DRAFT record with review blocks is not defined (spec D.18).

## Legal texts

Counsel writes these; they are not drafted here.

- **Privacy notice:** _[PLACEHOLDER: privacy notice, written by counsel (UK GDPR, PIPEDA)]_
- **Data processing agreement:** _[PLACEHOLDER: DPA template, written by counsel]_
- **Subprocessors:** _[PLACEHOLDER: subprocessor list, written by counsel]_
- **Deletion route** (beyond uninstalling the App): _[PLACEHOLDER: deletion request route, written by counsel]_

## Operating it

The Worker lives in [`hosted/`](../hosted/). Creating the GitHub App, the Cloudflare resources and
the secrets, and every deploy, are the operator's: [`docs/runbooks/hosted-provisioning.md`](runbooks/hosted-provisioning.md).
