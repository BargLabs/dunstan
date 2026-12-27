# The Dunstan claim format

Version 0.1.14. Draft. Licensed under Apache-2.0 (`spec/LICENSE`).

A coding agent that finishes a task writes a completion report. This specification defines a block
the agent declares inside that report, the checks a checker runs on each declared field against the
repository's own record, and the record the checker writes, which anyone can re-run and get the same
verdict.

## Contents

1. [Conventions](#1-conventions)
2. [Principles](#2-principles)
3. [Embedding the block in a report](#3-embedding-the-block-in-a-report)
4. [The block](#4-the-block)
5. [Reading the block](#5-reading-the-block)
6. [Evidence](#6-evidence)
7. [Claims and checks](#7-claims-and-checks)
8. [The overall verdict](#8-the-overall-verdict)
9. [The record](#9-the-record)
10. [Canonical bytes and digests](#10-canonical-bytes-and-digests)
11. [Signature](#11-signature)
12. [Re-running a record](#12-re-running-a-record)
13. [Versioning](#13-versioning)
14. [Security and privacy](#14-security-and-privacy)
15. [Examples](#15-examples)
16. [Reason codes](#16-reason-codes)
17. [Changes](#17-changes)

Not part of 0.1.4: [DRAFT 0.2.0: reader claims and retrieval](#draft-020-reader-claims-and-retrieval),
with [advisories from prose](#d11-advisories-from-prose), for the operator to check. Also not part
of 0.1, and informative: [Survey 0.1: the settleability report](#survey-01-the-settleability-report).
Normative since 0.1.13: the [GitLab profile 0.1](#gitlab-profile-01), which reads a GitLab merge
request where section 6 reads a GitHub pull request.

## 1. Conventions

The key words MUST, MUST NOT, REQUIRED, SHOULD, SHOULD NOT and MAY are to be interpreted as in BCP 14
(RFC 2119, RFC 8174) when, and only when, they appear in capitals.

The schemas are normative: `spec/schema/handback-block-0.1.schema.json` for the block and
`spec/schema/record-0.1.schema.json` for the record, both JSON Schema 2020-12. Where this text and a
schema disagree, the schema governs what is valid and this text governs what a valid value means.

A JSON Pointer is as in RFC 6901. "Code-unit order" is ascending order of UTF-16 code units, the
order RFC 8785 uses for member names. Timestamps are RFC 3339 in UTC with a `Z` offset.

Version 0.1 defines evidence for repositories hosted on GitHub.

## 2. Principles

These hold for every part of this specification. An extension that breaks one is not a Dunstan
extension.

- **No model decides.** A verdict is a pure function of the block, the evidence, and the subject
  repository the evidence was read for. The repository is the one input outside the block and the
  evidence, because `#N` in a block names issue N of it (section 4); the record holds it as
  `subject.repository` (section 9.3), so a record still carries every input. Nothing in a checker
  scores, classifies or interprets prose.
- **Fail closed.** A claim the record cannot answer is `unverifiable`, never `pass`. A report with no
  block, two blocks or an invalid block is `unverifiable`.
- **Re-runnable.** A record carries everything needed to recompute its verdict offline, and the
  command to re-run it online.
- **Evidence, not a gate.** A record states a verdict. The consumer's own gate decides what blocks a
  merge or a deploy.
- **No probabilities.** No probability, score, confidence or judgment of prose appears anywhere in a
  record.
- **Metadata, not source.** Evidence is pull request state, file lists, commit ids, check runs,
  closing references, test-report counts and deployments. A checker MUST NOT read, store or digest
  the contents of repository files.

## 3. Embedding the block in a report

A report is text. It is decoded as UTF-8 (the WHATWG UTF-8 decode: a leading byte order mark is
removed, and an invalid byte sequence becomes U+FFFD). The report's digest (section 9.4) is taken over
the bytes as received, before decoding.

A report carries its block as a fenced code block whose info string is exactly `dunstan-handback`,
containing one JSON object. A checker MUST find blocks with the following line algorithm and MUST NOT
use a general Markdown parser, so that every checker finds the same blocks in the same report.

1. Replace every CRLF, then every remaining CR, with LF. Split the text into lines on LF.
2. Scan the lines in order, outside any fence to start with.
3. Outside a fence, a line is an **opening fence** if it is up to three spaces, then a run of three
   or more backticks or three or more tildes, then the rest of the line. The **info string** is the
   rest of the line with leading and trailing spaces and tabs removed. A backtick run whose info
   string contains a backtick is not a fence. Every opening fence opens a fence, whatever its info
   string; it is a **handback fence** if its info string is exactly `dunstan-handback` (case
   sensitive, nothing before or after it).
4. Inside a fence, a line is the **closing fence** if it is up to three spaces, then a run of the
   opening character at least as long as the opening run, then only spaces and tabs. Every other
   line inside a fence is content. A fence opened inside another fence is content: a handback block
   quoted inside a longer fence (a four-backtick Markdown example, say) is not a declaration.
5. The content of a handback fence is its content lines joined with LF.
6. A handback fence still open at the end of the text is counted, and is `unterminated`.

A fence indented four or more spaces, or inside a block quote or list item, is not recognised.

The report MUST contain exactly one handback fence.

| Handback fences found | Block status | Reason |
| --- | --- | --- |
| 0 | `missing` | `block_missing` |
| 2 or more (terminated or not) | `ambiguous`, with the count | `block_ambiguous` |
| 1, unterminated | `invalid` | `block_invalid` (`unterminated_fence`) |
| 1, content fails section 5 | `invalid` | `block_invalid` (the error code) |
| 1, content passes section 5 | `found` | none |

A checker MUST NOT choose one of several blocks: two blocks are `ambiguous`, never "the first".

Which text is the report (a pull request body, one comment, a file, standard input, an API request)
is decided by the invocation, not by this specification. The invocation names exactly one report.

**A comment by its author.** An invocation may name the report as one comment by a named author,
as the reference checker's `dunstan check --report-comment-author <login>` and its Action's
`report-source: comment:<login>` do. The checker then lists the pull request's issue comments
(`GET /repos/{owner}/{repo}/issues/{number}/comments`), keeps those whose author's `login` equals
the login named, compared without regard to case, and takes the one with the latest `created_at`,
then, among those with the same `created_at`, the highest `id`, in whatever order the listing gives
them. The record's `report.source` is `kind` `pr-comment` with the locator
`GET /repos/{owner}/{repo}/issues/comments/<id>#body`, naming that comment by its id, so a re-run
never chooses again (section 12). An author with no comment, or a listing that cannot be read,
gives no record. The reference checker reads the listing in pages of 100, to a bound of 100 pages, as
it reads every listing; a listing whose 100th page is full has not ended, so it cannot be read, and
the checker never takes a comment from among those it read. The comments are not evidence, and their
reads are not sources.

## 4. The block

The block is one JSON object. Its fields in version 0.1:

| Field | Required | Value |
| --- | --- | --- |
| `dunstan` | yes | The spec version the block is written to, major and minor: `"0.1"`. |
| `headCommit` | yes | The 40-character lowercase hexadecimal id of the commit the report describes. |
| `filesChanged` | yes | Every repository-relative path the pull request changes. No duplicates. |
| `tests` | no | Test runs: `[{command, count, failures?, record}]`, at least one. |
| `checks` | no | `{total?, allSucceeded?, noneFailed?}`, at least one member. `noneFailed` since 0.1.6. |
| `references` | no | `[{issue, relation}]` or `[{commit, relation}]`, at least one. |
| `mergedAt` | no | When the pull request was merged, RFC 3339 UTC. |
| `deployedAt` | no | `{at, environment}`: a successful deployment to `environment` by `at`. |

Any other top-level member makes the block invalid (`additionalProperties: false`). Strictness is what
makes a declared field exact: a misspelt field is an error, not a silently skipped claim.

**Paths.** A repository-relative path is one or more segments separated by `/`. No segment is empty,
`.` or `..`, and there is no leading or trailing `/`. Paths are compared as exact strings: case
sensitive, with no Unicode normalisation.

**`tests[]`.** `command` is the command the agent ran, recorded and not checked. `count` is the number
of test cases executed; a run that executed test cases the record skips may count them, and section
7.5 says when that total passes (since 0.1.14). `failures`, if present, is the number that failed or errored. `record` names
the machine-readable test record the numbers are compared with. Version 0.1 defines two kinds. The
first names a record a CI run published:

```json
{ "kind": "junit", "workflow": ".github/workflows/ci.yml", "job": "test",
  "artifact": "junit-report", "path": "reports/junit.xml" }
```

`workflow` is the workflow file's path from the repository root, `job` the job's name as the run
records it, `artifact` the name of an artifact the run uploaded, and `path` the JUnit XML file's path
inside that artifact. A `junit` record MUST have exactly these members.

The second (since 0.1.9) declares counts from a run that left no record in CI, such as a run on the
agent's own machine:

```json
{ "kind": "local" }
```

A `local` record MUST have exactly that member. Its claims are `unverifiable` with
`local_run_not_in_record` (section 7.5): the repository's record holds nothing to compare them
with, and the block says so rather than naming a record that does not exist.

A record of any other `kind` is legal, with any other members, and its claims are `unverifiable`
with `no_comparable_record_field` (section 7.5).

**`references[]`.** `{issue: "#N" | "owner/repo#N", relation: "closes" | "cites"}`, or
`{commit: "<40 hex>", relation: "cites"}`. `#N` names issue or pull request N in the subject
repository. A commit is always in the subject repository.

**What the block does not carry.** The subject (repository and pull request) is not in the block. It
comes from the invocation (an Action's context, command-line flags, an MCP or API request) and is
recorded in the record. A block that names its own repository is invalid.

**Large pull requests.** `filesChanged` names every changed file, one path each; there is no
shorter form. GitHub limits a pull request body, and a comment, to 65,536 characters, so a pull
request that changes enough files (about 1,200 at about 50 characters a path) cannot carry a
complete block in its body. A block that names only some of the changed files fails: each file it
leaves out is its own `undeclared_file` row (section 7.3), by design, and nothing is hidden or
summarised. Such a pull request should say in its body, outside the block, that its block is
incomplete on purpose, so that a reader of the failing record knows why.

## 5. Reading the block

A checker reads the content of the one handback fence in this order and stops at the first error.

1. **JSON.** The content MUST be one JSON value under RFC 8259, with the I-JSON (RFC 7493)
   restrictions: no lone surrogates in any string, and no number outside the IEEE 754 double range.
   Arrays and objects MUST NOT nest more than 32 deep. Otherwise: `invalid_json`.
2. **Duplicate names.** No object may contain two members whose names are equal after unescaping.
   Otherwise: `duplicate_member`, with the pointer to the second member. (Parsers disagree on which
   duplicate wins, so a block with one is not one declaration.)
3. **Version.** If the value is an object whose `dunstan` member is a string of the form
   `major.minor` (both non-negative integers without leading zeros), and the checker does not
   implement that version (section 13): `unsupported_version`.
4. **Schema.** The value MUST validate against the block schema for the version. Otherwise:
   `schema_violation`, with at least one error giving the instance pointer and the failing JSON
   Schema keyword.

The error codes are exactly these five: `unterminated_fence`, `invalid_json`, `duplicate_member`,
`unsupported_version`, `schema_violation`. Any of them gives block status `invalid` and reason
`block_invalid`. Error messages are diagnostics; two checkers MAY word them differently, and MAY
report different schema keywords for the same invalid block.

A block that passes all four is `found`. Its digest is SHA-256 over its canonical bytes (section 10),
so reformatting the block does not change it.

## 6. Evidence

Evidence is the metadata a checker read, as a snapshot sufficient to recompute every claim offline.
The record schema defines its shape. Its sections:

| Section | Read when | Holds |
| --- | --- | --- |
| `pullRequest` | always | state, `merged`, `mergedAt`, `headSha`, `mergeSha`, `changedFiles` |
| `files` | always, if a block was found | the changed-file entries `{path, status, previousPath?}` and `complete` |
| `closingReferences` | a `closes` reference is declared | the pull request's closing issues, as `owner/repo#N` |
| `references` | a `cites` reference is declared, or a `closes` issue is not among the closing references | per cited issue or commit, and per such `closes` issue: `exists`, for a commit `reachableFromHead`, and for an issue GitHub answers as another issue `resolvedAs` |
| `closeEvents` | a `closes` target exists and is not among the closing references | per such target, under the identity it resolves to: its `type`, `state` and every ClosedEvent `{at, closer}`; and the pull request's `baseRef`, the repository's `defaultBranch` and the pull request's `commits` |
| `checkRuns` | `checks` is declared | the check runs at `headCommit`, each `{id, name, status, conclusion}` with its `checkSuiteId` (`check_suite.id`) and `appSlug` (`app.slug`) when the API gives them, and, for a run whose check suite is a workflow run's, that run's `workflowPath`, `workflowRunId` and `runAttempt`, and its `workflowName` when the listing gives one; and any `excludedIds` |
| `testRecords` | a `junit` test record is declared | per distinct record: the candidate runs, each `{runId, runAttempt, executed, skipped, failed}` (`skipped` since 0.1.14) |
| `deployments` | `deployedAt` is declared | the candidate deployments to that environment (section 7.6), each with its `relation` to the pull request |
| `sources` | always | one entry per read: `{kind, locator, sha256, etag?, readAt, error?}` |

**Read status.** Every section except `pullRequest`, `closeEvents` and `sources`, every entry of
`references`, `testRecords`, `deployments` and `closeEvents.targets`, and `closeEvents.pullRequest`,
carries a `status`:

- `ok`: the source answered with the data.
- `unreadable`, with the source `kind`: the read errored (any HTTP error other than the not-found
  cases below, a rate limit, a timeout, an unparseable body). Claims that depend on it are
  `unverifiable` with `source_unreadable:<kind>`.
- `unpopulated`, with the `field`: the source answered but without the field the claim needs (for
  example the GraphQL `closingIssuesReferences` connection absent or null). Claims that depend on it
  are `unverifiable` with `evidence_field_unpopulated:<field>`. A checker MUST NOT read an absent
  field as empty: an empty list is evidence that nothing is there, an absent one is no evidence.

A checker that cannot read the pull request MUST NOT write a record: a record's subject is always read,
never taken from the block.

**One pull request** (since 0.1.7). Some reads name the pull request by its number: its files, its
closing references and, in `closeEvents`, its base and its commits. They answer at whatever head the
pull request has when they run. The other reads name a commit the first read or the block gives.
So a checker MUST NOT write a record from evidence read while the pull request moved. Once it has
read the evidence, it reads the pull request again; that read is not a source. If the head, the
base branch, the state (open, closed or merged), or any other member `pullRequest` holds differs
from the first read, the checker discards everything it read and checks once more from a fresh
read. If the pull request moves again, it writes no record (`pull_request_moved`), as for a pull
request it cannot read. A pull request that moves and moves back between the two reads (a push and
a force-push back) is not seen, and a section read in between may hold the state it passed through.

**An absent section.** A checker writes every section the block needs (the table above), so a
section is absent only from evidence written by hand or cut short. An absent section, or an absent
entry of a section that is there, is no evidence: each claim that reads it is `unverifiable` with
`evidence_field_unpopulated:<section>`, never `fail`, where `<section>` is the member name below.

| Claim | Section it reads, and the entry |
| --- | --- |
| scope (section 7.3), every row | `files` |
| `closes` | `closingReferences`; for a target not among them, its `references` entry, then its `closeEvents` target (row 6 of section 7.4), each by its own name |
| `cites`, issue or commit | its `references` entry |
| `tests[]` count and failures, `junit` record | `files` (since 0.1.10: section 7.5, "A record the pull request produced"), then its `testRecords` entry |
| `checks.total`, `checks.allSucceeded`, `checks.noneFailed` | `checkRuns` |
| `deployedAt` | the `deployments` entry for its environment |

The head and `mergedAt` claims read `pullRequest`, which is never absent.

**Not found.** An issue, pull request or commit is `exists: false` only when the repository holding it
was read successfully and the item's own read answered not found. Each existence read, and the
answers it reads as not found:

| Read | Endpoint | Not found | Any other failed answer |
| --- | --- | --- | --- |
| a repository, before the first issue read in it | `GET /repos/{owner}/{repo}` | never | `unreadable`, kind `repository` |
| an issue or pull request | `GET /repos/{owner}/{repo}/issues/{number}` | HTTP 404 or 410 | `unreadable`, kind `issue` |
| a commit, in the subject repository | `GET /repos/{owner}/{repo}/git/commits/{sha}` | HTTP 404 or 410 | `unreadable`, kind `commit` |

GitHub answers not found for a repository the reader cannot see, so a not-found repository is
`unreadable` with kind `repository`, never `exists: false`. The subject repository is read with the
pull request and is not read again. A commit is read at the git-database endpoint, which answers
404 for a commit the repository does not have; `GET /repos/{owner}/{repo}/commits/{sha}` answers
422 for one, and a checker does not read it. No other status is not found: a 422, or any other
failed answer, from any endpoint is `unreadable`, never `exists: false`. (A `junit` record's
workflow-runs listing, section 7.5, that answers 404 on its first page names a workflow file the
subject repository does not have: no run, so no candidate run and `record_not_found`, which is
`unverifiable`.)

**Resolved identity.** GitHub answers the read of an issue that was transferred to another
repository with a redirect to the issue's new identity. A checker follows that redirect, and only
from the issue read to another issue on the same API. The issue's answer names the issue it is (its
`repository_url`, ending in `/repos/<owner>/<repo>`, and its `number`). When that is another issue
than the one read, the `references` entry records it as `resolvedAs`, `owner/repo#N`, compared as
section 7.4 compares issues; the entry's `ref` stays the issue read. An answer that does not name its
issue is unparseable, so the read is `unreadable` with kind `issue`, as is a redirect the checker
cannot follow or read. `resolvedAs` is in the evidence, so offline verify reads it as recorded.

**Close events.** GitHub records each close of an issue or a pull request as a ClosedEvent whose
`closer` is the pull request or the commit that closed it, or nothing. For each `closes` target that
exists and is not among the closing references, under `resolvedAs` when recorded (else as declared),
a checker reads with GraphQL `issueOrPullRequest`: `type` (`issue` or `pull_request`), `state`
(`open`, `closed`, or for a pull request `merged`) and every `timelineItems(itemTypes:
[CLOSED_EVENT])` node as `{at, closer}`, `at` its `createdAt`, `closer` `{kind: "pull_request",
ref: "owner/repo#N"}`, `{kind: "commit", oid}`, `{kind: "other"}` for any other closer type, or
`null`. A target read with an error, or with more than 1,000 ClosedEvents (ten pages of 100), is
`unreadable` with kind `issue`; an answer with no item is `unpopulated` with field
`issueOrPullRequest`. Once per pull request, `closeEvents.pullRequest` holds its `baseRef`
(`baseRefName`), its repository's `defaultBranch` (`defaultBranchRef.name`, `null` if there is none)
and its `commits`, every commit id it holds. A commit list shorter than the count GitHub gives for it
(GitHub lists at most 250) is `unreadable` with kind `pull_request_commits`, never short. The merge
commit is `pullRequest.mergeSha`. Both reads ask for ids, names, states and times only.

**Workflow runs.** Each run of a GitHub Actions workflow is a check suite of its own, and a check
run does not name its workflow. When any check run read has a `checkSuiteId`, a checker reads,
after the check runs, every workflow run at `headCommit` (`GET
/repos/{owner}/{repo}/actions/runs?head_sha=<headCommit>`, every page). For each check run whose
`checkSuiteId` is a listed run's `check_suite_id`, it records that run's `path`, less any `@` and
what follows it, as `workflowPath`, its `id` as `workflowRunId` and its `run_attempt` as
`runAttempt`. The listing gives each workflow run at its latest attempt, so `runAttempt` is that
attempt, not necessarily the one that created the check run. A check run whose suite no listed
run names, such as one an app other than GitHub Actions created, is recorded without the three. A
listing that is unreadable, or that names one check suite for two workflow runs, makes `checkRuns`
`unreadable` with kind `workflow_runs`: the check runs are never recorded as if no workflow run
had been read.

**Workflow names** (spec 0.1.5). From the same listing, a checker records each such run's `name`
as `workflowName`, beside its `workflowPath`. That is the workflow's name as GitHub shows it in a
check's `<workflow> / <job>`: the workflow file's `name:`, or its path when it sets none. It is
recorded exactly as given: not trimmed, not case-folded, and never derived from the path. It is
not the run's `display_title`, which is the run's title (a commit headline or a pull request
title). Where the listing gives the run no `name`, or `null`, or the empty string, the check runs
of that run are recorded without `workflowName`, and the rest of the run as above. A `name` that
is present and not a string is unparseable, as any other shape error in the listing is, and makes
`checkRuns` `unreadable` with kind `workflow_runs`. No section 7 check reads `workflowName`; it is
evidence for a reader claim that names a workflow (D.6 step 5).

**Source kinds.** `pull_request`, `pull_request_files`, `pull_request_commits`,
`closing_references`, `repository`, `issue`, `commit`, `compare`, `check_runs`, `workflow_runs`,
`artifact`, `deployments`.

**Sources.** `locator` names the request (method and path, or the GraphQL field read). `sha256` is
over the response body bytes as received. `etag` is the response's ETag, if any. `error` is present
when the read failed: `http_<status>`, `network` or `parse`. `readAt` is when the read completed. A
paginated read is one entry per page; if any page is unreadable, the section is unreadable.

`parse` also records a read that answered with a 2xx status and a body that is not the shape the
read expects. GitHub answers a GraphQL error with HTTP 200 and an `errors` member. A checker records
such a read with `error` `parse`, and what it reads (the closing references, the pull request's
side of the close events, or one close target) is `unreadable` with the read's kind
(`closing_references`, `pull_request_commits` or `issue`): never an answer, even beside `data`.

**Determinism.** So that two checkers reading the same answers write the same evidence: `files.entries`
are in code-unit order of `path`; `closingReferences.issues` in code-unit order; `checkRuns.runs` and
`deployments[].deployments` in ascending `id`; `testRecords[].runs` in ascending `runId`;
`references`, `testRecords` and `deployments` in order of first appearance in the block, one entry per
distinct reference, record or environment; `closeEvents.targets` likewise, one per distinct identity
read, each target's `events` in the order GitHub lists them; `closeEvents.pullRequest.commits` in
code-unit order, once each; `sources` in code-unit order of `kind`, then of `locator`, one entry per
locator.

## 7. Claims and checks

### 7.1 Claim rows

Each declared field produces one or more claim rows:

```json
{ "id": "count:/tests/0/count", "check": "count", "field": "/tests/0/count",
  "declared": 40, "observed": 38, "verdict": "fail", "reason": "count_mismatch" }
```

- `check` is one of `head`, `scope`, `reference`, `count`, `time`.
- `field` is the JSON Pointer to the declared value in the block.
- `id` is `<check>:<field>`, except for the omission rows of section 7.3.
- `declared` is the declared value; `observed` is what the evidence gives, or `null` when the claim is
  `unverifiable`.
- `verdict` is `pass`, `fail` or `unverifiable`. A `fail` or `unverifiable` row MUST carry a `reason`
  (section 16); a `pass` row MUST NOT.

Rows appear in this order: head; scope rows for `filesChanged` in block order, then omission rows in
code-unit order of path; reference rows in block order; count rows for each `tests[]` item in block
order (`count`, then `failures`), then `checks.total`, then `checks.allSucceeded`, then
`checks.noneFailed`; `mergedAt`; then `deployedAt`.

A checker that is not given a found block produces no rows.

### 7.2 Head

One row, `head:/headCommit`. It passes if `headCommit` equals the pull request's head SHA at read time
(`pullRequest.headSha`), and otherwise fails with `head_mismatch`. `observed` is the head SHA.

### 7.3 Scope, both ways

The **changed set** is every `path`, and every `previousPath`, in `files.entries`. A renamed or copied
file is declared if either its old or its new path is declared.

- **Declared, not changed.** Each `filesChanged[i]` is a row `scope:/filesChanged/<i>`. It passes if
  the path is in the changed set (`observed` is the matching entry's `path`), and otherwise fails with
  `declared_not_changed`.
- **Changed, not declared.** Each entry neither of whose paths is declared is its own row, with `id`
  `scope:undeclared:<path>`, `field` `/filesChanged`, `declared` `null`, `observed` the entry's path,
  verdict `fail`, reason `undeclared_file`. This is the omission check. An omission never passes, and
  is never folded into another row.

If the list is incomplete (`files.complete` is `false`), every scope row is `unverifiable` with
`file_list_truncated`, and a single omission row `scope:undeclared` (`field` `/filesChanged`,
`declared` and `observed` `null`) stands for the files that could not be listed. `complete` MUST be
`false` when the listing returned fewer entries than `pullRequest.changedFiles`, or reached the API's
limit of 3,000 files. If the list is unreadable, the same rows are `unverifiable` with
`source_unreadable:pull_request_files`.

### 7.4 References

One row per `references[i]`, `reference:/references/<i>`. `#N` resolves to `owner/repo#N` in the
subject repository.

Two issue references name the same issue when their owners and their repository names are equal
compared without regard to case, as GitHub's names are, and their numbers are equal exactly:
`Example-Org/Example-Repo#1` among the closing references is `example-org/example-repo#1`, and
neither is `#10`. Every comparison of an issue in this section is so: with the closing
references, a `references` entry, `resolvedAs`, a `closeEvents` target and a ClosedEvent's pull
request closer. A commit id is compared exactly.

- **`closes`** names a target, an issue or a pull request, that the pull request P closes. It passes
  (row 1) if the target is among P's closing references as the API records them (GraphQL
  `closingIssuesReferences`). Text in the pull request body that GitHub did not record does not
  count. GitHub leaves out of that list any issue whose repository the reader cannot see, so a target
  missing from the list does not by that alone fail: the checker reads it as it reads a cited one
  (section 6, "Not found"), and the claim is
  - `unverifiable` with `source_unreadable:repository` if the target's repository is unreadable;
  - `unverifiable` with `source_unreadable:issue` if the target's read errors;
  - `fail` with `not_found` if the target does not exist (the issues API answers for a pull request
    number too, so a pull request target exists);
  - `pass` if the target exists, its entry records `resolvedAs` (section 6, "Resolved identity": an
    issue transferred to another repository), and that identity is among the closing references.

  The closing references are not GitHub's whole record of a close: they list issues only, never a
  pull request; they leave out an issue that a keyword in a commit message closed; and GitHub does
  not act on keywords in a pull request into a branch other than the default. GitHub's record of a
  close is the closer of the target's ClosedEvent (section 6, "Close events"). Otherwise, with T the
  target's `closeEvents` entry (under `resolvedAs` when recorded), the claim is, in this order:

  | # | Evidence | Verdict, reason |
  | --- | --- | --- |
  | 2 | some ClosedEvent of T has closer P (`kind` `pull_request`, `ref` P) | `pass` |
  | 3 | some ClosedEvent of T has a commit closer whose `oid` is one of `closeEvents.pullRequest.commits` or `pullRequest.mergeSha` | `pass` |
  | 4 | P is open and unmerged (`state` `open`, `merged` `false`) | `unverifiable`, `closing_link_unsettled` |
  | 5 | P is merged, `baseRef` is not `defaultBranch`, and T's `state` is `open` | `unverifiable`, `closing_base_not_default` |
  | 6 | T, or the part of `closeEvents.pullRequest` a row above needs, is unread or absent | `unverifiable`, with its `source_unreadable:<kind>` or `evidence_field_unpopulated:<field>` (`closeEvents` when the section or T's entry is absent) |
  | 7 | T's `state` is `closed`, and its read is complete but holds no ClosedEvent (`events` is empty) | `unverifiable`, `closing_event_unsettled` |
  | 8 | otherwise: T open after a merge into the default branch, T closed by another pull request, another commit or no recorded closer (a ClosedEvent whose `closer` is `null`), or P closed without merging | `fail`, `not_closing` |

  Rows 2 and 3 read every ClosedEvent, not only the latest: a target P closed that was later reopened
  was closed by P. A row 2 or 3 pass needs only the event it rests on, so it passes whatever else is
  unread. Row 3 needs `closeEvents.pullRequest.commits` only for a commit that is not the merge
  commit, and row 5 needs `baseRef` and `defaultBranch`. GitHub computes the closing references
  asynchronously after a pull request is opened or its body is edited, so while P is open an absence
  may yet change (row 4). Keywords do not act on a non-default base, but a later merge of that base
  into the default branch can still close T by a commit message, so row 5 is not yet decidable; the
  record holds no commit message, so a body keyword on a non-default base, which never closes T,
  stays row 5 for as long as T is open. GitHub sets T's `state` to closed before T's timeline shows
  the ClosedEvent (observed, section 17), so a closed T whose complete read holds no ClosedEvent at
  all has a close that is not yet recorded, and it may be P's (row 7). A ClosedEvent whose `closer`
  is `null` is not row 7: the close is recorded, and it records no closer. A close by another pull
  request, another commit, or no recorded closer is not P's close (row 8).
  `observed` is `{closing: [...]}`, with `exists: false` added for `not_found`; `ref` (the target
  read) and `resolvedAs` added when the target resolved to another identity; `closedBy`, the
  ClosedEvent `{at, closer}` a row 2 or 3 pass rests on; `state` and `events`, T's, for `not_closing`;
  and `null` for an `unverifiable` row (section 7.1).
- **`cites`, issue or pull request,** passes if it exists, and otherwise fails with `not_found`.
  `observed` is `{exists}`.
- **`cites`, commit,** passes if the commit exists in the subject repository, and otherwise fails
  with `not_found` (since 0.1.11). A cited commit need not be in the head's history: one that landed
  on the base branch after the pull request branched, or one on another branch, is a true citation.
  Whether the head reaches it (it is the head, or an ancestor of it) is read and recorded, and
  decides nothing; a read of it that failed still leaves the row `unverifiable` with
  `source_unreadable:compare`, since the entry holds both fields or neither. `observed` is
  `{exists, reachableFromHead}`.

A field the reader could not read is `unverifiable` (`evidence_field_unpopulated:<field>` or
`source_unreadable:<kind>`), never `fail`.

### 7.5 Counts

**Tests.** For `tests[i]` with a `junit` record, the **candidate runs** are the runs of that workflow
file whose head SHA is `headCommit`, each at its latest attempt, that have a job named `job` and an
artifact named `artifact` containing a file at `path`. In that file, a test case is a `testcase`
element. It is **executed** unless it has a `skipped` child, **skipped** if it has one, and
**failed** if it is executed and has a `failure` or `error` child; each test case counts once.
Suite-level count attributes are not used. The evidence records each candidate run's `executed`,
`skipped` (since 0.1.14) and `failed` test cases (section 6).

- `count:/tests/<i>/count` compares `count` with the executed test cases, and, where they differ,
  with the executed and skipped test cases together (since 0.1.14).
- `count:/tests/<i>/failures`, if `failures` is declared, compares it with the failed test cases.
  Skipped test cases do not enter it.

Each passes if equal and fails with `count_mismatch` if not. With no candidate run, the rows are
`unverifiable` with `record_not_found`. With several candidate runs (for example one per triggering
event) that agree on the number, that number is used; if they disagree, `unverifiable` with
`record_ambiguous`. A checker MUST NOT pick one run.

**A total that counts skipped test cases** (since 0.1.14). A run that executes a test
another environment skips (one that needs a local service, say) counts it, and the record does
not. So `count:/tests/<i>/count` passes in either of two cases, and fails in no other:

1. `count` equals the executed test cases: the row is as above, and its `observed` is that number.
2. Otherwise, in every candidate run, the executed test cases (on which the runs agree) plus that
   run's skipped test cases, at least one, equal `count`. The row passes, and its `observed` is
   `{"executed": <n>, "skipped": <m>}`, so that the row itself shows the arithmetic: a declared
   1070 against a file of 1067 executed and 3 skipped test cases is `declared 1070 = 1067 executed
   + 3 skipped in the record`.

If some candidate runs give the sum and others do not (the runs disagree on the skipped number),
the row is `unverifiable` with `record_ambiguous`: a checker MUST NOT pick the run that makes the
declaration pass. Any other unequal total fails with `count_mismatch`, and its `observed` is the
executed count, as before. A run that holds no `skipped` member (a record written before 0.1.14)
never gives the sum, so such a record is decided as it was. No reason code is added. A gate reads
these rows as it reads any other (section 8.1); this version changes no gate.

A file that is not well-formed JUnit XML makes
the artifact read `unreadable`. So does an artifact the run uploaded that has expired (the listing
marks it `expired`), and an artifact whose archive cannot be downloaded (GitHub answers 410 for an
expired one): the rows are `unverifiable` with `source_unreadable:artifact`, never
`record_not_found`, because the run did upload the record.

**The named job's latest attempt** (since 0.1.8). A checker reads a run's jobs at their latest
attempt (`GET /repos/{owner}/{repo}/actions/runs/{run_id}/jobs?filter=latest`) and its artifacts by
name (`GET /repos/{owner}/{repo}/actions/runs/{run_id}/artifacts?name=<artifact>`), and the artifact
listing is the whole run's, not one attempt's. An artifact counts only if it was created within the
latest attempt of a job named `job`: its `created_at` is at or after that job's `started_at` and at
or before its `completed_at`, compared to the second (section 7.6), and the job's `run_attempt`,
where the listing gives one, is no later than the run's `run_attempt` the runs listing gave. A JUnit
artifact is uploaded by a step of the job, so every honest record is within that window, including
a job that "re-run failed jobs" left at an earlier attempt: its latest attempt is the one that
passed, and its artifact is that attempt's. Otherwise, and also where that job has not completed
(`completed_at` is `null`), or a time the window needs is absent, the archive is never downloaded,
and the artifact read is `unreadable`: the rows are `unverifiable` with `source_unreadable:artifact`,
never `record_not_found`, because the run did upload a record. A time present in either listing that
is not a UTC timestamp is unparseable, as any other shape error is, and makes the record `unreadable`
with kind `workflow_runs`. The window is decided from the two listings the checker already reads,
whose digests are in `sources`; the evidence records its outcome, as it records an expired
artifact's, and holds no time of a job or an artifact.

**Several artifacts of the name** (since 0.1.12). The artifact listing can give more than one
artifact named `artifact` for one run: a run whose test job was re-run keeps each attempt's upload.
The window is applied first, to every artifact of the name. Exactly one within it is the record,
whatever earlier attempts' artifacts the listing also gives, and is read as above. More than one
within it makes the artifact read `unreadable`, because a checker MUST NOT pick one. So does any
artifact of the name with no `created_at`, wherever it falls, because the window cannot place it.
In both cases the rows are `unverifiable` with `source_unreadable:artifact`, never
`record_not_found`.

**A record the pull request produced** (since 0.1.10). On `pull_request`, GitHub runs the
workflow file as the pull request has it, so a pull request that changes the workflow a `junit`
record names can make its own CI publish any count: the record is then its own evidence, and the
claim would pass against counts the change itself wrote. Before the counts are compared, and
before the record's read status is looked at, a checker reads the changed-file entries
(`files.entries`, section 7.3), which it reads whenever a block is found:

1. If the record's `workflow` equals the `path` or the `previousPath` of an entry, compared as
   paths are (section 4), both rows (`count:/tests/<i>/count`, and `count:/tests/<i>/failures`
   when `failures` is declared) are `unverifiable` with `record_producer_changed_by_pr`. This holds
   whatever the counts are, and also when the list is incomplete: the entry is listed, so the
   workflow did change. A changed producer is never `pass` and never `fail`. The paths are the
   changed set of section 7.3, so the `previousPath` of a `copied` entry counts too: a pull request
   that only copies the workflow to another path is left `unverifiable`, never passed.
2. Otherwise, if `files` cannot show that the workflow is unchanged, the rows take the reason the
   scope rows take for the same state (section 7.3): `file_list_truncated` when `files.complete`
   is `false`, since an unlisted entry may be the workflow; `source_unreadable:pull_request_files`
   when the list is unreadable; and `evidence_field_unpopulated:files` when the section is absent
   (section 6). These are the reasons for an unread or incomplete list wherever it is read, so no
   new reason is needed: the claim is unsettled because the file list is, not because the
   producer changed.
3. Otherwise the rows are decided as above.

The rule reads only the workflow file's own path. It does not follow what that workflow runs or
calls; section 14 lists what it does not catch. It adds no read, no request and no evidence field.

For a `local` record (since 0.1.9) the rows are `unverifiable` with `local_run_not_in_record`, and
nothing is read for it: no CI run holds its counts. For a record of any other kind the rows are
`unverifiable` with `no_comparable_record_field`. A test count is never compared with a check-run
total, or with anything other than the record it names.

**Checks.** The check runs are those the API lists for `headCommit`, the latest run per key, less
any the checker excluded: a checker running inside a check run MUST exclude that run and list its
id in `checkRuns.excludedIds`. GitHub names an Actions check run after its job, not its workflow,
and each run of a workflow is a check suite of its own. The key is what one check is:

1. a run with a `workflowPath`: the workflow path and the name. Two workflows that each have a job
   `test` give two keys, so both are counted and neither hides the other. One workflow run more
   than once on `headCommit` (on `push` and on `pull_request`, or again when the pull request is
   reopened) gives one key per job, so each job is counted once, as its latest workflow run ran it;
2. otherwise a run with a `checkSuiteId`: the check suite and the name. This is a run of no
   workflow, such as one an app other than GitHub Actions created, and every run of a record
   written before `workflowPath` was recorded. No path is inferred for it. If one app put two check
   suites on one commit, its runs of a name would be counted once per suite, which can fail a
   correct claim, never pass a wrong one;
3. otherwise the name alone: every run of a record written before `checkSuiteId` was recorded, so
   such a record counts as it did then.

The latest run of a key is the one with the highest `workflowRunId`, then the highest
`runAttempt`, then the highest `id`; a run without the first two compares as 0 on them, so among
runs of no workflow the highest `id` is the latest. Two runs of different kinds of key, such as a
run with a `workflowPath` and a run of the same name with neither member, never supersede each
other: both are counted, which can fail `allSucceeded`, never pass it. An excluded run also
supersedes every run of its own identity with a lower `id`, whatever its key: a checker run again on
the same head (after the pull request body is edited) runs in a new run of its workflow, and its
earlier runs are its own. A run's identity is its `name` and, for a run with a `workflowPath`, that
path; for a run without one, its `appSlug`, unless that app is `github-actions`; for a run with
neither a `workflowPath` nor a `checkSuiteId` (a record written before suites were recorded),
nothing more. Two kinds of run have no identity the record can show: a run with a `checkSuiteId`
and neither a `workflowPath` nor an `appSlug`, and a run with no `workflowPath` whose `appSlug` is
`github-actions`. Every workflow in a repository creates check runs as `github-actions`, both its
jobs' runs and any it creates through the API with its `GITHUB_TOKEN`, and a job whose check suite
the workflow runs listing did not return has no `workflowPath`; so that app names no checker. A run
without an identity supersedes nothing, and no excluded run supersedes it, except as the latest run
of its key. So an excluded run hides an earlier run of its name only when the two have one key, or
one identity: one workflow, one app other than `github-actions`, or, in a record that recorded no
check suites, the name alone. Any other run of its name is counted, which can fail `allSucceeded`,
never pass it. A check run a checker creates through the API joins a check suite GitHub chooses and
has that suite's key and identity; a checker's own runs should have names no other check uses. A
checker that creates check runs through the API should create them with its own GitHub App's
token, so that its runs have an identity: created with `GITHUB_TOKEN` outside a workflow run's
suite, they have none, and the checker's own earlier runs in other suites are counted, which can
fail a correct claim, never pass a wrong one.

**At the head** (since 0.1.8). The check runs are read at `headCommit`, and `checkRuns.commit`
records the commit they were read at. Where that is not the pull request's head
(`pullRequest.headSha`), they are another commit's check runs and say nothing about the head: every
`checks` row is `unverifiable` with `check_runs_not_at_head`, whatever the runs hold. A checker
reads them at `headCommit`, so this is the case where the head row fails with `head_mismatch`
(section 7.2); the rule is in the check, not the reader, so that offline verify applies it to every
record, from both members it already holds. An unreadable or absent `checkRuns` keeps its own
reason.

- `count:/checks/total` compares `total` with the number of check runs counted so, each key once;
  `count_mismatch` if unequal.
- `count:/checks/allSucceeded` compares `allSucceeded` with an observed value: `false` if any
  completed run's conclusion is anything other than `success` (including `skipped` and `neutral`);
  otherwise `unverifiable` with `checks_incomplete` if any run is not completed; otherwise `true`. It
  fails with `all_succeeded_mismatch` if the declared and observed values differ. With no check runs
  at all it is `unverifiable` with `no_check_runs`: a vacuous truth is not a pass.
- `count:/checks/noneFailed` (since 0.1.6) compares `noneFailed` with an observed value over the
  same counted runs. The conclusions that do not fail are a closed list: `success`, `skipped` and
  `neutral`. The observed value is `false` if any completed run's conclusion is not in that list,
  including `failure`, `cancelled`, `timed_out`, `action_required`, `stale`, `startup_failure`, no
  conclusion, and any value this specification does not name. Otherwise it is `unverifiable` with
  `checks_incomplete` if any run is not completed. Otherwise it is `unverifiable` with
  `no_succeeded_check_runs` if no run concluded `success`: a head where every run was skipped or
  neutral shows that nothing failed and that nothing ran, which is not a pass. Otherwise it is
  `true`. It fails with `none_failed_mismatch` if the declared and observed values differ. With no
  check runs at all it is `unverifiable` with `no_check_runs`. Where `allSucceeded` reads a skipped
  or neutral run as not succeeded, `noneFailed` reads it as not failed; a completed run with any
  other conclusion makes both `false`.

### 7.6 Time

Times are compared to the second: fractional seconds are discarded before comparing.

- `time:/mergedAt` fails with `not_merged` if the pull request is not merged, and with `premature` if
  the declared time is earlier than the recorded merge time. Otherwise it passes. `observed` is the
  recorded merge time. A merged pull request without a recorded merge time is `unverifiable` with
  `evidence_field_unpopulated:merged_at`.
- `time:/deployedAt` compares the declared `{at, environment}` with the deployments to `environment`.
  - **Candidates.** The deployments of the head commit, plus, for a merged pull request, every
    deployment created at or after the recorded merge time and at or before `at`. The evidence lists
    every candidate, so two checkers reading the same answers list the same deployments. The head
    commit here is the observed head, `pullRequest.headSha`, not the declared `headCommit` (the
    check runs and test records are read at `headCommit`); where the two differ, the head row fails
    with `head_mismatch` (section 7.2), and every `checks` row is `unverifiable` with
    `check_runs_not_at_head` (section 7.5, since 0.1.8).
  - **Relation.** Each candidate carries `relation`: `head` (its commit is the head commit), `merge`
    (the merge commit), `descendant` (a commit that has the merge commit as an ancestor, read with
    the compare API), `unrelated` (compare answered and it is not a descendant), or `unknown` (the
    compare read failed). For a pull request that is not merged, only `head` applies.
  - **Verdict.** The claim passes if a candidate with relation `head`, `merge` or `descendant` has a
    `success` status created at or before `at`; `observed` is the earliest such success time.
    Otherwise, if a candidate with relation `unknown` has such a success, the claim is
    `unverifiable` with `source_unreadable:compare`. Otherwise it fails with `no_deployment`.
  - A deployment of a later commit on the base branch therefore counts once the merge commit is its
    ancestor (decided 2026-10-04).

### 7.7 Unreadable sources

Any evidence source that errors makes every claim depending on it `unverifiable` with
`source_unreadable:<kind>`, whatever the declared value.

## 8. The overall verdict

1. `fail` if any claim row fails.
2. Otherwise `unverifiable` if the block status is not `found`, if any row is `unverifiable`, or if
   there are no rows. An empty result is a claim, and it does not pass.
3. Otherwise `pass`.

A failing row decides the verdict even beside unverifiable rows: a claim the record contradicts is a
fail whatever else could not be read.

### 8.1 A gate that requires claims (informative)

This subsection is informative. It adds no requirement on a block, a checker or a record, and it
changes no verdict.

A record answers only for what its block declares. A block that declares only the required fields,
`dunstan`, `headCommit` and `filesChanged` (section 4), can pass, though it says nothing about tests
or check runs. Whether a pull request must also declare `tests` or `checks` is the consumer's
policy, not the record's: a record holds no policy (section 2, "Evidence, not a gate"). The record
keeps the block as `block.value` (section 9.4), so a gate can read from the record itself which
claims were declared.

A gate reads a record only once it holds one it can rely on:

- **Trusted.** A record is unsigned by default (section 11), and offline verify (section 12) shows
  only that a record agrees with the evidence it carries, not that the evidence was read from the
  forge. A gate uses a record it wrote itself, with `dunstan check` or `dunstan rerun`, or one
  signed by an issuer in its own allowed-signers file (section 11). A record the agent under check
  could have written, such as a file in its own pull request, is not one.
- **For the gated head.** `predicate.subject` names the repository, pull request and head the gate
  gates. A record for another pull request, or for an earlier head of this one, says nothing about
  this head.
- **Current.** An online re-run writes a new record and leaves the old one (section 12), so one head
  can hold an older `pass` and a later `fail`. A gate decides on a record read when it gates, not on
  whether some `pass` record was ever written for the head.

For example, a gate that writes its own record and requires a test claim and a `checks.noneFailed`
claim:

```sh
dunstan check --repo "$REPO" --pr "$PR" --report-pr-body --out record.json
jq -e --arg repo "$REPO" --argjson pr "$PR" --arg head "$HEAD_SHA" '
  .predicate.subject.repository == $repo
  and .predicate.subject.pullRequest == $pr
  and .predicate.subject.headSha == $head
  and .predicate.verdict == "pass"
  and (.predicate.block.value.tests | length > 0)
  and .predicate.block.value.checks.noneFailed == true' record.json
```

`$HEAD_SHA` is the head the gate gates, so a head that moves after the record is read is denied.
Because the verdict is `pass`, every declared claim held, so the declared `noneFailed: true` is what
the record shows.

Such a gate follows the in-toto attestation framework's monotonic principle: a policy in which
ignoring an attestation, or a field within one, never turns a deny into an allow. Stated that way,
the gate is **deny unless a trusted, current `pass` record for the gated head exists** that declares
what the policy requires. It denies on `fail`, on `unverifiable`, on a missing record, on a record
for another pull request or head and on a record whose block lacks a required claim, which is
section 2's "fail closed" in in-toto's terms. A gate that also keeps earlier records may deny on a
later `fail` or `unverifiable` record for the same head; that adds denies and never an allow. How a
record reads in in-toto's and other formats' terms: [`docs/interop.md`](../docs/interop.md).

### 8.2 What a verdict does not show (informative)

This subsection is informative. It adds no requirement and changes no verdict.

A verdict answers whether the block's claims agree with the record. It does not answer whether the
work is right. "The tests ran and 34 passed" and "these were the right tests" are separate claims,
and a record can only settle the first: a change can pass every declared claim and still be wrong.

| Verdict | What it shows | What it does not show |
| --- | --- | --- |
| `pass` | The record agrees with every claim the block declares. | That the change is correct, that the tests are the right ones, or anything the block does not declare (section 8.1). |
| `fail` | The record contradicts the block in at least one row. | That the change itself is wrong. |
| `unverifiable` | The record cannot settle the block. | That a claim is false, or that it is true. |

The reference checker prints the line for the verdict beside it, in its CLI, its MCP tool and its
Action summary. The record does not hold it: a record states a verdict and no prose about it
(section 2).

### 8.3 Context beside a verdict (informative)

This subsection is informative. It adds no requirement, no read and no record member, and it
changes no verdict.

Some evidence a record already holds bears on how far a `pass` can be trusted without deciding any
claim. The reference checker prints it beside the verdict as context, worked out from the record
when it is printed, so it can be worked out again from any record, including one written before
this subsection.

- **A changed workflow.** On `pull_request`, GitHub runs the workflows as the pull request has them
  (section 7.5, "A record the pull request produced"), so a pull request that changes a workflow
  can change what its own check runs and test records show: skip a job, drop a test step, or relax
  what counts as success. Each `files.entries` entry whose `path` or `previousPath` starts with
  `.github/workflows/` is printed as a changed workflow. Where no entry does but the list cannot
  show that none changed (`files.complete` `false`, or the section unreadable or absent), the
  checker prints that workflow changes are unknown, with the reason the scope rows give. Nothing is
  printed for a record with no found block, whose file list was not read, or for a GitLab record.

Only the workflow file's path is read. No path is taken to be a test file: which files are tests
is not in the record, and a checker does not guess (section 14). Section 7.5's rule, which makes
the counts `unverifiable` when the workflow that produced the record changed, is a rule on claims;
this is context only, and holds for every workflow the pull request changes.

A DRAFT record can carry more evidence to print as context: a baseline, the test counts at the pull
request's base commit (D.13), and test paths, the patterns the consumer counts as test files, by
which the changed files that are tests are listed (D.14). It can also carry commit trailers, what
the pull request's commits declare of their session's logs and their authorship (D.16), printed
after the verdict: a declaration, never evidence. And it can carry session logs (D.17): one line per
session, printed after the verdict, gives how many observed claims the session has, how many the
pull request holds, and why the rest are unverifiable. After those lines, where a found block and
the logs differ (D.17.8): a declared file no write tool in the logs wrote, a written pull request
file the block did not declare, a pull request file list not read in full, a declared local test run
with no test command in any log, and a declared head no log names. A missing event is not proof that something did not happen, so none of these is a
claim row or a verdict. One thing about session logs is not context: with no block, a DRAFT record's
verdict comes from its logs (D.17.9), and a line under the verdict says so. Nor are review blocks
(D.18): when they chain from the handback block's head to the pull request's head, the head row
passes and their files the agent's own commits did not change are not undeclared; a line under the
verdict says whether they did. And it can carry a finding on CI failures (D.19): a failed check
run at the head, or failed test cases in a declared record, that the block does not declare, printed
after the verdict as "not mentioned in the handback block", never as a claim row or a verdict.

## 9. The record

A record is an in-toto Statement v1, the shape Cejel's attestations use, so a consumer that ingests
one ingests the other.

```json
{
  "_type": "https://in-toto.io/Statement/v1",
  "subject": [ ... ],
  "predicateType": "https://barglabs.ai/dunstan/record/v0.1",
  "predicate": { ... }
}
```

### 9.1 Subject

1. The head commit: `{"name": "git+https://github.com/<owner>/<repo>@<sha>", "digest": {"gitCommit":
   "<sha>"}}`, where `<sha>` is the observed head (`predicate.subject.headSha`).
2. When the block status is `found`, and only then, the block: `{"name": "handback-block", "digest":
   {"sha256": "<block.sha256>"}}`.

### 9.2 Predicate type

`https://barglabs.ai/dunstan/record/v0.1`. It names the major and minor version of this specification.

Every identifier this specification gives, each predicate type and each schema's `$id`, is under
`https://barglabs.ai/dunstan/` (decided 2026-11-16, section 17), and each resolves: a predicate
type to a page that describes it, a schema `$id` to the schema itself.

### 9.3 Predicate

| Member | Value |
| --- | --- |
| `spec` | The full version of this specification the checker implements, `"0.1.4"`. |
| `checker` | `{name, version, digest: {sha256}}`; the digest is of the distributed checker artifact that ran. |
| `report` | `{sha256, source: {kind, locator}}`, `kind` one of `pr-body`, `pr-comment`, `file`, `stdin`, `api`. |
| `block` | `{status, sha256, value}`, plus `reason` and `count` or `errors` when not `found`. |
| `subject` | `{repository, pullRequest, headSha, mergeSha}`, from the invocation and the pull request read. `repository` is `owner/repo` as the pull request read names its base repository (`base.repo.full_name`); the claims are computed with it (section 2). |
| `evidence` | Section 6. |
| `claims` | Section 7, in the order given there. |
| `verdict` | Section 8. |
| `digests` | `{claims, evidence}`, section 10. |
| `rerun` | `{offline, online}`: the commands that re-run this record, section 12. |
| `assurance` | `{status: "unsigned", issuer: "self-generated"}`, or the signed form of section 11. |

### 9.4 The report and the block

The record carries the report's SHA-256 (over its bytes as received) and never its text. The block is
the claim and is kept: `block.value` is the parsed block, `block.sha256` its digest. For a block that
is not found, `sha256` and `value` are `null`; `missing` carries `reason: "block_missing"`, `ambiguous`
carries `reason: "block_ambiguous"` and the `count`, and `invalid` carries `reason: "block_invalid"`
and `errors: [{code, pointer?, keyword?}]`. Error messages are not recorded.

A record carries no timestamp other than `readAt` in `evidence.sources`.

## 10. Canonical bytes and digests

Every digest in a record is lowercase hexadecimal SHA-256 over the RFC 8785 (JSON Canonicalization
Scheme) bytes of a JSON value, never over pretty-printed JSON.

- `block.sha256` is over `block.value`.
- `digests.claims` is over the `claims` array.
- `digests.evidence` is over `evidence` with its `sources` member removed. `sources` is provenance:
  response bodies change for reasons no claim reads (an `updated_at`, for example), and `readAt` lives
  only there. The digest therefore covers exactly the snapshot the claims are computed from, and an
  online re-run reports `evidence_changed` only when something a claim reads has changed (decided
  2026-10-04).

Re-running on another machine MUST give identical `claims`, `verdict` and `digests`. When the sources
answer the same, only `readAt` values may differ; `evidence.sources` is outside every digest.

## 11. Signature

A record MAY be signed. A local or CI record is unsigned by default.

A signed record is stored as exactly its JCS bytes (no pretty-printing, no trailing newline) with
`assurance` set to `{status: "signed", issuer: <principal>, keyFingerprint: "SHA256:..."}` before
signing. The signature is a detached SSH signature, ed25519 key, namespace `dunstan-record`:

```sh
ssh-keygen -Y sign -n dunstan-record -f signer-key.pub record.json      # writes record.json.sig
ssh-keygen -Y verify -f allowed_signers -I <principal> -n dunstan-record \
  -s record.json.sig < record.json
```

Verification needs `ssh-keygen` and the verifier's own allowed-signers file, and nothing from Dunstan.
The namespace is distinct from every other signing namespace, so a Dunstan signature cannot be
replayed as a signature of anything else. A signature attests who issued the record, not that the
verdict is correct; re-running (section 12) checks the verdict.

## 12. Re-running a record

**Offline verify** (`rerun.offline`) uses only the record. It MUST recompute the claims and the
verdict from `block.value`, `evidence` and `subject.repository` with the recorded checker
version, recompute the three digests, and check the subject digests. Every recomputed value MUST
match the recorded one byte for byte; any difference fails verification and names the member that
differs.

**Online re-run** (`rerun.online`) re-reads the sources for the same subject and the recorded block.
It does not re-read the report: the recorded block is the claim. If the new evidence digest differs,
it MUST report `evidence_changed` with the differing evidence fields (JSON Pointers, `sources`
excluded) and the new verdict, and write the new record separately. It MUST NOT overwrite the old
record.

## 13. Versioning

The specification is versioned with Semantic Versioning. The block's `dunstan` member names the major
and minor version; the record's `spec` names the full version; the predicate type and the schema file
names carry the major and minor.

- A patch release clarifies text or corrects an erratum. It MUST NOT change which blocks are valid.
  It changes a verdict only where a rule contradicted section 2, and section 17 names each such
  change.
- While the major version is 0, each minor version is a major version (Semantic Versioning item 4):
  a 0.1 checker refuses a `"0.2"` block.
- A checker MUST refuse a block whose major version it does not implement, as `block_invalid` with
  `unsupported_version`. It never reads such a block as the nearest version it knows.

**Decided for 1.0** (decided 2026-10-14; not made in 0.1). Version 1.0 will align the record with
two in-toto conventions. The predicate type will name the major version only,
`https://barglabs.ai/dunstan/record/v1`, and `spec` will carry the full version: in-toto's TypeURI
reflects the major version and treats minor versions as monotonic, so a 1.1 record will keep the
1.0 predicate type, where the rule above would give it a new one. The head commit's subject entry
(section 9.1) will carry `git+https://github.com/<owner>/<repo>@<sha>` in `uri`, the resource
descriptor's field for a global identifier, instead of in `name`, and may name the pull request in
its `annotations`. Both are format changes for 1.0. A 0.1 record is unchanged: its predicate type
stays `https://barglabs.ai/dunstan/record/v0.1` and its subject is as section 9.1 gives it. How a
record reads in in-toto, SLSA and other formats' terms, with what does not carry over:
[`docs/interop.md`](../docs/interop.md).

## 14. Security and privacy

- A record holds no file contents and no report text, only digests and metadata. Publishing a record
  publishes the block, the repository and pull request numbers, file paths, check names, check suite
  ids, the slugs of the apps that created check runs, workflow names, the paths, ids and attempts
  of the workflow runs check runs belong to and (spec 0.1.5) those workflows' names, and deployment
  environment names.
- The block is untrusted input. Its paths are validated as repository-relative and are compared as
  strings, never opened.
- A JUnit file is read for element counts only.
- A `junit` record's file is produced by the pull request's own CI run, and on `pull_request`
  GitHub runs the workflow file as the pull request has it, so a pull request can produce its own
  evidence. Since 0.1.10, a pull request that changes the named workflow file, as a path or a
  previous path, has its tests rows `unverifiable` with `record_producer_changed_by_pr` (section
  7.5). The rule starts from the workflow's exact path, which the changed-file list decides
  deterministically. It does not catch a pull request that changes what the workflow runs without
  changing the workflow file itself:
  - the test reporter's configuration (for example `pytest.ini`, `jest.config.*`,
    `vitest.config.*`);
  - local actions and reusable workflows the named workflow calls;
  - scripts, and `package.json` test scripts, the job runs;
  - the test files themselves.

  A checker does not guess at these: which files a job reads is not in the record, and section 2
  forbids reading file contents to find out.
- Nothing in a record is a probability or a judgment, so nothing in it can be tuned by rewording a
  report.
- With `--trailers` (DRAFT D.16) the checker reads the pull request's commit message bodies and
  keeps only the trailer lines D.16 names; it never fetches a URL a trailer gives.
- With `--session-log` (DRAFT D.17) a record publishes session ids, harness, agent and model names,
  tool names, the repository paths a session wrote, and command classes and pattern ids; never a
  prompt, a response, a command string, an absolute path or a hash.

## 15. Examples

The examples are **illustrative**. They use a made-up repository, `example-org/example-repo`, and
made-up ids. The source digests in the example records are digests of placeholder text, not of real
responses, and the checker digest is a placeholder. The tests in `src/spec/` check every example
against the schemas and check each record's block, report and claim and evidence digests.

- `spec/examples/blocks/valid/`: `minimal.json` (the three required fields), `full.json` (every
  field), `rename.json` (the pull request renames `src/storage/blobs.ts` to
  `src/storage/blob-store.ts`; the block declares the new path, which is enough),
  `non-junit-test-record.json` (a `tap` test record, whose count is unverifiable) and
  `local-test-record.json` (a `local` test record, since 0.1.9).
- `spec/examples/blocks/invalid/`: each file is named `<code>.<slug>.json`, or
  `schema_violation.<keyword>.<slug>.json`, for the error it must produce.
- `spec/examples/reports/`: each file is named `<status>.<slug>.md` for the status extraction must
  return: one block, none, two, malformed JSON, an unterminated fence, a `json` fence, an info string
  with a suffix, and an example block quoted inside another fence.
- `spec/examples/records/`: `pass.json`, `fail.json` (an undeclared file and a short test count,
  which fail, beside a `closes` of an existing issue missing from an open pull request's closing
  references, which is `unverifiable` with `closing_link_unsettled`: a `fail` decides even beside an
  `unverifiable` row; its evidence holds the issue's close events, open with none, which the open
  pull request leaves unsettled), `unverifiable.json` (a non-JUnit test record and unreadable check runs),
  `unverifiable.local-test-run.json` (a `local` test record, both rows `unverifiable` with
  `local_run_not_in_record`; since 0.1.9) and `block_missing.json`.

## 16. Reason codes

| Reason | Verdict | Meaning |
| --- | --- | --- |
| `block_missing` | block | No handback fence. |
| `block_ambiguous` | block | More than one handback fence. |
| `block_invalid` | block | The one block failed section 5; see its error code. |
| `head_mismatch` | fail | `headCommit` is not the pull request's head. |
| `declared_not_changed` | fail | A declared path is not in the changed set. |
| `undeclared_file` | fail | A changed file is not declared. |
| `file_list_truncated` | unverifiable | The changed-file list is incomplete. |
| `not_closing` | fail | The target exists, is not among the closing references of a merged or closed pull request, and no ClosedEvent of it names that pull request or one of its commits as the closer; a closed target has at least one ClosedEvent. |
| `closing_link_unsettled` | unverifiable | The target exists but is not among the closing references of an open pull request, which GitHub may not have computed yet. |
| `closing_base_not_default` | unverifiable | The pull request merged into a branch other than the default, and the target is still open: a later merge into the default branch may yet close it. |
| `closing_event_unsettled` | unverifiable | The target is closed, and its complete close-event read holds no ClosedEvent: GitHub sets the state before its timeline shows the event, so who closed it is not yet recorded. |
| `not_found` | fail | The cited issue, pull request or commit, or the issue a `closes` names, does not exist. |
| `not_reachable` | fail | The cited commit is not reachable from the head. Not given since 0.1.11 (section 7.4); a record of 0.1.10 or earlier may carry it. |
| `count_mismatch` | fail | A declared count differs from the record. A declared test count is not a mismatch where it equals the executed and skipped test cases together in every candidate run (section 7.5, since 0.1.14). |
| `all_succeeded_mismatch` | fail | `allSucceeded` differs from the conclusions of the check runs counted, the latest per workflow path and name (section 7.5). |
| `none_failed_mismatch` | fail | `noneFailed` differs from the conclusions of the check runs counted, read against the closed list `success`, `skipped`, `neutral` (section 7.5). |
| `checks_incomplete` | unverifiable | A check run has not completed. |
| `no_check_runs` | unverifiable | There are no check runs at the head. |
| `no_succeeded_check_runs` | unverifiable | No check run counted at the head concluded `success`, and none failed: nothing failed, and nothing ran (`noneFailed`, section 7.5). |
| `check_runs_not_at_head` | unverifiable | The check runs were read at a commit other than the pull request's head (`checkRuns.commit` is not `pullRequest.headSha`; section 7.5, since 0.1.8). |
| `no_comparable_record_field` | unverifiable | The test record's kind has no comparable field in this version. |
| `local_run_not_in_record` | unverifiable | The test record is `local`: the counts are from a run that left no record in CI (section 7.5, since 0.1.9). |
| `record_producer_changed_by_pr` | unverifiable | The pull request changes the workflow file the `junit` record names, as a path or a previous path, so the record is the change's own evidence (section 7.5, since 0.1.10). Not caught: the reporter's configuration, local actions and reusable workflows the workflow calls, scripts and `package.json` test scripts the job runs, and the test files themselves (section 14). |
| `record_not_found` | unverifiable | No run carries the named test record. |
| `record_ambiguous` | unverifiable | Candidate runs disagree on the number. |
| `not_merged` | fail | The pull request is not merged. |
| `premature` | fail | The declared merge time is before the recorded one. |
| `no_deployment` | fail | No successful deployment to the environment by the declared time. |
| `evidence_field_unpopulated:<field>` | unverifiable | The source answered without the field. |
| `source_unreadable:<kind>` | unverifiable | The source errored. |

**DRAFT reasons.** Not part of 0.1: no claim row gives them, and a 0.1 record never carries them.
An observed claim (DRAFT D.17.4) gives them, in a DRAFT record only, with its verdict, and a
session-log verdict (D.17.9) carries them as its reasons. A review chain that does not hold (DRAFT
D.18) carries `review_chain_gap` as its reason; the claim rows are then the handback block's alone.

| Reason | Verdict | Meaning |
| --- | --- | --- |
| `commit_not_in_pull_request` | fail | DRAFT (D.17.4, D.17.9): the commit a session log names is neither the head nor one of the pull request's commits, read in full. |
| `head_not_in_session_logs` | unverifiable | DRAFT (D.17.9): no block, and the pull request's head is not among the 40-hex commits of the session logs an adapter read. |
| `commit_format_differs` | unverifiable | DRAFT (D.17.4): the commit a session log names is not 40 hex (64 hex, or another form). |
| `path_not_in_pull_request` | unverifiable | DRAFT (D.17.4): a path a session's tool wrote is not among the pull request's complete changed files. |
| `write_not_completed` | unverifiable | DRAFT (D.17.4): the write has a `preToolUse` and no `postToolUse`. |
| `path_unmapped` | unverifiable | DRAFT (D.17.4): the path is not under `--session-log-root`, or no root was given. |
| `command_local_only` | unverifiable | DRAFT (D.17.4): a classified command ran on the agent's machine, which the record does not hold. |
| `command_unclassified` | unverifiable | DRAFT (D.17.4): a command no pattern of the rules classifies. |
| `review_chain_gap` | none (context) | DRAFT (D.18): the review blocks after the handback block do not chain from its head to the pull request's head, or do not match git: a block is invalid or starts elsewhere, the last ends short of the head, a commit is missing, outside its range or out of order, or `filesChanged` differs from what the commits change. `reviewChain.mismatch` names the first. The verdict is the handback block's alone. |

## 17. Changes

- **DRAFT D.18, review blocks** (2026-12-19, not a 0.1 version). By the operator's ruling of
  2026-12-18, an agent's handback block is never rewritten or moved, and every later push is
  declared in a `dunstan-review` block after it. D.18 reads those blocks. When they chain from the
  handback block's head to the pull request's head and match git (each block's commits are git's
  commits in its range, a merge of the base left out, read in full, and its `filesChanged` is what
  those commits change), the head row passes and a pull request file a review block lists is not
  `undeclared_file`, unless the agent's own commits changed it (read from the comparison of the
  base with the handback block's head; unread or truncated, no file is dropped). When they do not,
  the verdict is the handback block's alone and the record names the first mismatch. A review
  block is its writer's claim, recorded as theirs in `predicate.reviewChain`, never a claim row.
  Section 16 gains the DRAFT reason `review_chain_gap`. The DRAFT schema gains `reviewChain`,
  `digests.reviewChain`, the evidence members `reviewCommits` and `agentFiles`, and
  `$defs/reviewBlock`. The 0.1 sections, schemas and records, and every record of a report with
  no review block, are unchanged.

- **0.1.14** (2026-11-30). A declared test total that counts the record's skipped test cases
  passes, and the row names all three counts, by the operator's ruling of 2026-11-21. It ships in
  the checker release after 0.1.26; the checker version moves at that release.

  **Why.** On each pull request of one consumer repository that runs one suite,
  `count:/tests/0/count` failed with `count_mismatch`: the agent declared the test cases its own
  run executed (1068, then 1070), and CI's JUnit file held three fewer executed and three skipped
  (1065 and 1067), because three tests need a sibling checkout CI does not have. The difference
  recurs and has a known cause, and the row read the same as an ordinary miscount.

  **The rule.** Section 7.5, "A total that counts skipped test cases": the count row passes where
  `count` equals the executed test cases, or, in every candidate run, the executed and skipped
  test cases together; the latter row's `observed` is `{"executed": <n>, "skipped": <m>}`. Runs
  that disagree on whether the total is that sum are `unverifiable` with `record_ambiguous`. Every
  other unequal total fails with `count_mismatch` and the executed count observed, as before. The
  `failures` row is unchanged.

  **The record.** Each `testRecords` run holds `skipped` (section 6), and `record-0.1.schema.json`
  admits it as an optional member, so a record written before 0.1.14, which has none, still
  validates, verifies and is decided as it was. The DRAFT 0.2.0 and GitLab profile schemas refer
  to the 0.1 run shape and change with it. No reason code, request or token permission is added.
  Example records: each carries spec 0.1.14, and `pass.json` and `fail.json` hold `skipped` 0.

  **What changes.** A count row that failed only because the declared total included test cases
  the record skipped now passes, and says so. No other row changes. This is report-only: no
  required check, workflow, Action input or gate changes, and `dunstan template` declares the
  executed count as before.

- **What a verdict does not show** (2026-11-17, not a 0.1 version). Section 8.2, informative, states
  for each verdict what it shows and what it does not: a `pass` shows that the record agrees with
  the declared claims, not that the change is correct or that the tests are the right ones. The CLI,
  the MCP tool and the Action print that line beside the verdict. Section 8.3, informative, has
  them print, as context, each workflow file the pull request changes, worked out from the file
  list the record already holds; the operator ruled that the context names workflow files only and
  no test files, and is printed, not recorded. No record, block, claim row or verdict changes. It
  ships in checker 0.1.24.

- **The identifiers' domain** (2026-11-16, not a 0.1 version). The operator decided that the
  identifiers stay under `https://barglabs.ai/dunstan/`: the predicate types (section 9.2, G.2,
  D.1) and the schemas' `$id`s. Records written since 0.1.0 already carry them, and they already
  resolve. The domain had been left open until the repository went public. No identifier, record,
  block or verdict changes; section 9.2 now says that each identifier resolves.

- **0.1.13** (2026-11-15), checked by checker 0.1.23. The operator made the GitLab profile 0.1
  normative, ruling on each of the draft's open questions (G.9) as the reference implementation
  already behaves, and promoted the informative survey 0.1 from DRAFT. Sections 1 to 16, the block format and every GitHub
  verdict are unchanged, and a GitHub record differs from a 0.1.12 one only in `spec`.

  **GitLab.** A GitLab record has `predicateType` `https://barglabs.ai/dunstan/record/v0.1-gitlab`
  and `spec` `"0.1.13-gitlab-0.1"`, and validates against `record-gitlab-0.1.schema.json`, renamed
  from `record-gitlab-0.1-draft.schema.json`. That schema admits a record of the DRAFT pair
  (`record/v0.1-gitlab-draft`, `"<0.1 version>-gitlab-0.1-draft"`), written by checkers 0.1.18 to
  0.1.22, and never one name of each, so a DRAFT record still verifies (G.2). No read, evidence
  member, claim row or verdict changes.

  **Survey.** The survey record's `format` is `"dunstan-survey-0.1"`, and its schema
  `survey-0.1.schema.json`, renamed from `survey-0.1-draft.schema.json`; it admits the DRAFT name,
  `"dunstan-survey-0.1-draft"`, so a survey record checkers 0.1.13 to 0.1.22 wrote still verifies
  (S.5). The survey stays informative.

- **0.1.12** (2026-11-14). A clarification of section 7.5, checked by checker 0.1.22 (issue #141).
  Section 7.5 counts an artifact only if it was created within the named job's latest attempt
  (0.1.8), but did not say what a listing with several artifacts of the name means. Checker 0.1.21
  read any run listing more than one as `unreadable` before applying the window. So a run whose test
  job was re-run, which lists one artifact per attempt, gave `unverifiable` count rows with
  `source_unreadable:artifact`, although exactly one artifact was the latest attempt's. The code was
  stricter than the text, so this patch writes down the rule the text already implied rather than
  changing it (section 13).

  **The rule.** Section 7.5, "Several artifacts of the name": the window is applied to every
  artifact of the name first. Exactly one within it is read; more than one within it, or any
  artifact of the name with no `created_at`, is `unreadable`.

  **What changes.** A count row that checker 0.1.21 gave `unverifiable` only because an earlier
  attempt's artifact was also listed is now decided on the latest attempt's record, as section 7.5
  already required. No other row changes. No request, token permission or evidence field is added,
  and the record and block schemas are unchanged.

  **An observation 0.1.8 left open.** The 0.1.8 entry says it had not been observed whether GitHub's
  artifact listing keeps an earlier attempt's artifact after a re-run. It does: on 2026-11-14, two
  runs at `run_attempt` 2 whose test job re-ran each listed two artifacts of one name, one per
  attempt. The 0.1.8 entry is left as it was written.

- **0.1.11** (2026-11-10). A cited commit only has to exist, checked by checker 0.1.18 (issue
  #127). Under 0.1.10 a `cites` reference to a commit passed only if the commit was the head or an
  ancestor of it, and a commit that existed but was not failed with `not_reachable`. A `cites`
  reference names a commit the work refers to, and that commit need not be in the pull request's
  history: one that landed on the base branch after the branch was made, or one on another branch,
  is a true citation. Two such rows were adjudicated as checker defects in the agent-account
  measurement window. A `closes` reference is unaffected, and no relation claims ancestry.

  **The rule.** Section 7.4: a `cites` commit passes if it exists in the subject repository, and
  fails with `not_found` if it does not. `reachableFromHead` is still read and recorded in the
  evidence and in `observed`, and decides nothing. Section 16 keeps `not_reachable` for records
  of 0.1.10 and earlier and says it is not given since 0.1.11.

  The evidence is unchanged: the commit and its compare with the head are read as before, and no
  request, field or token permission is added or removed. `record-0.1.schema.json` and the block
  schema are unchanged, and the claim reason keeps `not_reachable`, so a record written before
  0.1.11 stays valid. The block version stays `"0.1"`: every block valid under 0.1.10 is valid.

  **Verdicts that change.** A `cites` commit row that failed with `not_reachable` passes. A pull
  request whose verdict was `fail` only on such rows is now `pass`, or `unverifiable` if another row
  is. Every other claim is unchanged. Section 13 says a patch release changes a verdict only where
  a rule contradicted section 2. This one changes a verdict where the rule did not: the 0.1.10 rule
  was decided on the record, but on a fact a `cites` does not assert, so a true citation read as a
  false claim. The operator decided on 2026-11-10 to make the change in a patch release
  regardless, as 0.1.9 changed which blocks are valid.

  **Records already written.** A 0.1.10 record is verified offline by the checker it names
  (section 12); checker 0.1.18 refuses it at `/predicate/checker`. Recomputed under 0.1.18, a
  record with a `not_reachable` row has that row `pass`, and every other record gets the same
  claims and verdict. `dunstan rerun` of it re-reads the sources and writes a new record.

  Example records: each carries spec 0.1.11 and checker 0.1.18. `pass.json` cites a commit the head
  reaches, so its claims, verdicts and digests are unchanged. The acceptance case
  `cites-unreachable-commit`, a planted defect expected to fail with `not_reachable`, is a positive
  control now, and the planted `cites-nonexistent-commit` takes its place as the commit case
  (`docs/acceptance/preregistration-0.1.md`, addendum of 2026-11-10). The DRAFT advisory
  comparison becomes 0.5.0 (D.11.2, D.12): a `commit` advisory of 40 hex that the head does not
  reach `agrees`, where 0.4.0 gave `differs:not_reachable`.

- **DRAFT GitLab profile 0.1** (2026-11-10, not a 0.1 version). Adds the informative
  [DRAFT GitLab profile 0.1](#gitlab-profile-01): how a checker reads a GitLab merge request
  for every evidence section, the `predicate.subject.forge` member a GitLab record carries, and
  `spec/schema/record-gitlab-0.1-draft.schema.json`. Every evidence section has a GitLab source:
  `pullRequest`, `files`, `closingReferences`, `references` and `closeEvents`; `checkRuns` from the
  head pipeline's jobs and bridges, by one job status table; `testRecords` from the named job's
  artifacts archive, counted by Dunstan; and `deployments` from the project's deployments, by one
  deployment status table. A project in a subgroup is named by its full path, in the GitLab schema
  only. What has no GitLab equivalent is listed in G.6: an issue's `exists: false` and
  `resolvedAs`, a check run's suite, app and workflow, a deployment's status events, a fast-forward
  merge's merged commit without a squash, the comment report and the advisory. Nothing normative
  changes: the version stays 0.1.10, `record-0.1.schema.json` and the block schema are unchanged,
  and every GitHub record is written exactly as before.

- **0.1.10** (2026-11-09). A test record the pull request produced, checked by checker 0.1.17. A
  `tests[]` claim with a `junit` record settles against a JUnit file the named workflow uploaded at
  the head (section 7.5), and on `pull_request` GitHub runs that workflow as the pull request has
  it. Under 0.1.9 a pull request that edited the workflow could make its own CI publish any count,
  and the claim passed against evidence the change itself wrote; 0.1.9 said so in section 14 and
  changed no verdict. The operator ruled on 2026-11-02 that the claim fails closed, with a named
  reason, once the agent-account measurement window had closed (it closed 2026-11-09).

  **The rule.** Section 7.5 gains "A record the pull request produced". If the record's `workflow`
  is the `path` or the `previousPath` of a changed-file entry, both tests rows are `unverifiable`
  with the new reason `record_producer_changed_by_pr` (section 16), whatever the counts, and
  before the record's read status or its counts are looked at. Where `files` cannot show the
  workflow unchanged, the rows take the reason that state already has: `file_list_truncated`,
  `source_unreadable:pull_request_files` or `evidence_field_unpopulated:files`, as the scope rows
  do. So tests rows read `files` for the first time, and section 6's table of absent sections says
  so. Section 14's informative bullet becomes the rule's statement and lists what it does not
  catch: the reporter's configuration, the local actions and reusable workflows the workflow calls,
  the scripts and `package.json` test scripts the job runs, and the test files themselves.

  The evidence is unchanged: `files` was already read whenever a block was found, and no request,
  field or token permission is added. `record-0.1.schema.json`'s claim reason gains
  `record_producer_changed_by_pr`. The DRAFT schema refers to the 0.1 claim reason and holds no
  copy of it, and no advisory or reader claim gives the new reason, so it is unchanged. The block
  schema is unchanged and the block version stays `"0.1"`: every block valid under 0.1.9 is valid.

  **Verdicts that change.** For a block whose `tests[]` names a `junit` record: where the pull
  request changes that workflow, rows that passed, failed or were unverifiable for another reason
  are `unverifiable` with `record_producer_changed_by_pr`; where `files` is incomplete, unreadable
  or absent, they take that reason. A pull request whose verdict was `fail` only on such a test
  row is now `unverifiable`, and one whose verdict was `pass` with such a row is now
  `unverifiable`. Every other claim, and every block with no `junit` record, is unchanged. Section
  13 says a patch release changes a verdict only where a rule contradicted section 2; this one
  does, as the operator decided: a count the change itself wrote is no evidence of the claim, and a
  pass on it broke "fail closed".

  **Records already written.** A 0.1.9 record is verified offline by the checker it names (section
  12); checker 0.1.17 refuses it at `/predicate/checker`. Recomputed under 0.1.17, a record whose
  block names a `junit` record whose workflow its `files` lists, or whose `files` is incomplete or
  unread, has those tests rows changed as above, and every other record gets the same claims and
  verdict. `dunstan rerun` of it re-reads the sources and writes a new record.

  Example records: each carries spec 0.1.10 and checker 0.1.17. None changes its own record's
  workflow, and each whose block names a `junit` record has a complete, read `files`, so their
  claims, verdicts and digests are unchanged. No acceptance fixture changes: none changes its
  record's workflow, and the two whose `files` is incomplete or unreadable (`file-list-truncated`,
  `files-unreadable`) declare no tests. In the informative DRAFT survey section, survey mapping 0.3
  adds the remedy line for the new reason (S.4); its columns are unchanged, and the new reason is
  counted as unverifiable, not as not record-checkable, because the record exists.

- **0.1.9** (2026-11-02). A test record kind for a local run, checked by checker 0.1.14. Most
  claims about tests in completion reports cannot be checked from a repository's record: the run
  was local, or the repository's CI publishes no test counts. Section 7.5 settles a `tests[]` claim
  only against a JUnit file a named workflow run uploaded, so an agent that ran its tests only on
  its own machine could name no record honestly: a `junit` record would name one that does not
  exist, and gave `record_not_found`, which reads as a record that went missing; any other kind gave
  `no_comparable_record_field`, which reads as a record this version cannot compare.

  **A `local` record.** `{"kind": "local"}`, with exactly that member, declares counts from a run
  that left no record in CI (section 4). Its rows are `unverifiable` with the new reason
  `local_run_not_in_record` (sections 7.5 and 16), and nothing is read for it. Every other kind
  that is not `junit` stays `no_comparable_record_field`. `handback-block-0.1.schema.json` gains
  `localRecord`, applied when `kind` is `local`; `record-0.1.schema.json`'s claim reason gains
  `local_run_not_in_record`. The DRAFT schema refers to the 0.1 claim reason and holds no copy of
  it, and no advisory or reader claim gives the new reason (an advisory `test_count` names the
  record kind `report-prose`), so it is unchanged. The evidence is unchanged: no request, field or
  token permission is added. The block version stays `"0.1"`.

  Section 13 says a patch release does not change which blocks are valid. This one does, as the
  operator decided on 2026-11-02: a block whose test record is `{"kind": "local"}` with any other
  member was valid under 0.1.8, as every kind that is not `junit` was, and is `block_invalid`
  (`schema_violation`, `additionalProperties`) under 0.1.9; and a block whose test record is
  exactly `{"kind": "local"}` keeps its verdict, `unverifiable`, with the reason
  `local_run_not_in_record` in place of `no_comparable_record_field`. Every other block is valid as
  before and gets the same claims and verdict.

  **Informative.** Section 14 gains a bullet: a `junit` record is produced by the pull request's
  own CI run, from the workflow file as the pull request has it, so a pull request that changes the
  named workflow or its reporter's configuration produces its own evidence. No verdict changes; a
  rule for that case is left to a later version. In the informative DRAFT survey section, survey
  mapping 0.2 counts `local_run_not_in_record` as not record-checkable (S.4), and the survey record
  names whether it read with a token, `selection.reader` (S.5).

  **Records already written.** A 0.1.8 record is verified offline by the checker it names
  (section 12); checker 0.1.14 refuses it at `/predicate/checker`. Recomputed under 0.1.14, a
  record whose block declares a `local` test record with exactly its kind has those rows
  `unverifiable` with `local_run_not_in_record`, and every other record gets the same claims and
  verdict. `dunstan rerun` of it re-reads the sources and writes a new record.

  Example records: each carries spec 0.1.9 and checker 0.1.14. None declares a `local` record, so
  their claims, verdicts and digests are unchanged. `unverifiable.local-test-run.json` is added
  with its report, `found.local-test-run.md`, and the example blocks gain
  `valid/local-test-record.json` and
  `invalid/schema_violation.additionalProperties.local-record-extra-member.json`. No acceptance
  fixture changes, and every case keeps its rows.

- **0.1.8** (2026-10-15). Two changes to section 7.5, checked by checker 0.1.12. Both are from
  the open questions of the correctness review's supplement, read against checker 0.1.11 at commit
  `147b854`.

  **The named job's latest attempt.** Checker 0.1.11 read a run's jobs at their latest attempt and
  required the record's job among them, then took the artifact of the record's name from the
  run's artifact listing, which is the whole run's, with no check of which attempt uploaded it, and
  recorded the counts with the run's latest `run_attempt`. In a full re-run whose second attempt
  failed before its upload step, an artifact the first attempt uploaded, if the listing still gives
  it, would be read as the second attempt's result: a test claim could pass on counts the latest
  attempt never produced, which section 2 forbids. Whether GitHub's artifact listing keeps an
  earlier attempt's artifact for a run re-run in full has not been observed; the rule holds either
  way. An artifact now counts only if it was created within the latest attempt of a job named
  `job`, from that job's `started_at` to its `completed_at`, by a job whose `run_attempt` is no
  later than the run's; otherwise the record is `unreadable` with kind `artifact`, and the archive
  is not downloaded (section 7.5, "The named job's latest attempt"). A job that "re-run failed
  jobs" did not re-run keeps its earlier attempt as its latest, and its artifact is created inside
  it, so it is read as before.

  The window is read from the jobs and artifact listings the checker already reads: no request,
  token permission or evidence field is added, and the evidence schema is unchanged. The evidence
  does not record the times. The window decides whether the artifact is read at all, and an
  artifact outside it has no counts to record; its outcome is recorded as `unreadable` with kind
  `artifact`, as an expired artifact's is, the listings' digests are in `sources`, and offline
  verify recomputes the claims from that section as it does for an expired artifact. Recording the
  times would let verify recompute the window only for the artifacts that were read, which are
  never the ones the rule refuses. An online re-run reads the listings again and applies the
  window.

  **Check runs at another commit.** The check runs are read at `headCommit`, and `checkRuns.commit`
  records where. Where that is not `pullRequest.headSha`, checker 0.1.11 counted another commit's
  runs for the head. The head row already failed with `head_mismatch`, so the overall verdict was
  `fail`, but the `checks` rows could pass on that commit's runs. Every `checks` row is now
  `unverifiable` with the new reason `check_runs_not_at_head`. The comparison is in the check, not
  the evidence reader: the verdict is a function of the block and the evidence, both members are in
  every record, and offline verify recomputes it, including for a record written before this
  change or by hand. The reader reads at `headCommit` as section 6 says, and refusing there would
  record a read that succeeded as unread. The record schema's claim reason gains
  `check_runs_not_at_head`, and the DRAFT schema's advisory note gains
  `unanswered:check_runs_not_at_head`, which an advisory `checks_succeeded` or `check_count` gives
  on such a record. Test records are read at `headCommit` too, and their evidence names no commit,
  so no check can compare one; where `headCommit` is not the head, the head row fails with
  `head_mismatch`, as before.

  **Records already written.** A 0.1.7 record is verified offline by checker 0.1.11, which it names
  (section 12); checker 0.1.12 refuses it at `/predicate/checker`. Recomputed under 0.1.12, a record
  whose `checkRuns.commit` is not `pullRequest.headSha` has every `checks` row `unverifiable` with
  `check_runs_not_at_head`, and its verdict stays `fail` on `head_mismatch`; every other record
  gets the same claims and verdict, since the evidence holds no times to apply the window to.
  `dunstan rerun` of it re-reads the sources as 0.1.12 reads them and writes a new record.

  Example records: each carries spec 0.1.8 and checker 0.1.12. Each reads its check runs at the
  head, or could not read them, so their claims, verdicts and digests are unchanged. One acceptance
  case changes its rows: `head-mismatch` reads its check runs at the declared commit, so its two
  `checks` rows are `unverifiable` with `check_runs_not_at_head`, and its verdict stays `fail` on
  `head_mismatch` (acceptance addendum of 2026-10-15). No fixture's evidence changes, and every
  other case keeps its rows. A 0.1 block stays valid.

- **0.1.7** (2026-10-15). Erratum to section 7.5, corrected in checker 0.1.11, and a second read
  of the pull request in section 6 ("One pull request" below). Found by the
  security review of commit `411180d` (finding 2). Since the 0.1.4 amendment of 2026-10-12 ("Checks
  per check suite" below), an excluded run superseded every run of its name with a lower `id`, in
  any suite. A failed job named `dunstan` in `.github/workflows/security.yml` (`id` 10), the
  Action's own excluded `dunstan` run (`id` 20) and a successful `test` (`id` 30) were counted as
  `test` alone: `checks.total: 1`, `checks.allSucceeded: true` and `checks.noneFailed: true` all
  passed. A contributor who named a failing job `dunstan`, or the name of the Action's own job,
  hid it from every `checks` claim the Action checked. That pass rested on a run the check had set
  aside, not on evidence that every check succeeded, which section 2 forbids: a false pass in the
  0.1 gate. Branch protection, which reads the check runs itself, was not affected.

  An excluded run now supersedes only the earlier runs of its own identity (section 7.5): its name
  and its `workflowPath`; for a run without one, its name and its `appSlug`, unless that app is
  `github-actions`; for a run of a record that recorded no check suites, its name alone, as before.
  A run with a `checkSuiteId` and neither a `workflowPath` nor an `appSlug` has no identity the
  record can show, and neither has a run with no `workflowPath` whose `appSlug` is `github-actions`;
  such a run supersedes nothing, and no excluded run supersedes it except as the latest run of its
  key. So the security workflow's failed `dunstan` job is counted, and `allSucceeded` fails with
  `all_succeeded_mismatch`. The key, the order of runs within a key, the excluded ids and every
  other 0.1 rule are unchanged.

  **`github-actions` is not an identity.** Every workflow in a repository creates check runs as
  `github-actions`. An app with its own credentials is identified by its slug, because only its
  token can create a run as it; `github-actions` identifies no checker. As first written, 0.1.7 gave
  a run of no workflow by `github-actions` the identity of that app and its name, and two cases
  passed a wrong `checks` claim. A workflow with `checks: write` that created a failed `dunstan`
  run through the API with its `GITHUB_TOKEN`, outside a workflow run's suite, had the identity of
  the Action's own `dunstan` run and a lower `id`, and was superseded. An Actions job named
  `dunstan` whose check suite the workflow runs listing did not return had no `workflowPath`, the
  same identity, and was superseded too. Corrected before release, still spec 0.1.7 and checker
  0.1.11: a run of no workflow by `github-actions` has no identity. So an excluded run hides an
  earlier run of its name only when the two have one key, or one identity: one workflow, one app
  other than `github-actions`, or the name alone in a record that recorded no check suites. Every
  other run of its name is counted, which can fail `allSucceeded`, never pass it.

  **The Action's own runs.** The Action excludes its job's check run and the `dunstan` check run it
  creates through the API (`POST /repos/{owner}/{repo}/check-runs`; `docs/action.md`). Its job's run is a job of its workflow, so it carries that
  workflow's `workflowPath`, and the job's runs from an earlier run on the head (before the body was
  edited) or an earlier attempt carry the same path and name: they are superseded, as before. The
  `dunstan` run carries the `appSlug` of the token that created it and joins a check suite GitHub
  chooses. With an app's own token that is the app's suite, of no workflow, so the app's earlier
  `dunstan` runs share its identity and are superseded. With the workflow's `GITHUB_TOKEN` the app
  is `github-actions`, and the suite may be a workflow run's, whose `workflowPath` the run then
  carries; if it is not, the run has no identity. Which suite GitHub chooses has not been observed:
  the probe of 2026-10-13 created no check run. Three known limits follow.
  - If an earlier `dunstan` run and the excluded one joined the suites of two different workflows,
    the earlier one is counted. That can fail a correct claim (`count_mismatch`,
    `all_succeeded_mismatch`), never pass a wrong one.
  - If the Action's `dunstan` run is created with `GITHUB_TOKEN` outside a workflow run's suite, it
    has no identity, and its earlier runs in other suites are counted. That can fail a correct
    claim, never pass a wrong one. A checker that creates check runs through the API should create
    them with its own GitHub App's token (`docs/action.md`).
  - If GitHub puts the Action's `dunstan` run in the suite of a workflow run that has a job named
    `dunstan`, the two have one key (section 7.5, item 1), the later is the latest, and that job is
    not counted. This is the key's rule, which 0.1.7 does not change. A checker's own runs should
    still have names no other check uses.

  The section 7.5 erratum leaves the evidence unchanged: it adds no request, field or token
  permission, and both schemas are unchanged. A 0.1 block stays valid.

  **Records already written.** A 0.1.6 record is verified offline by checker 0.1.10, which it names
  (section 12); checker 0.1.11 refuses it at `/predicate/checker`. Recomputed under 0.1.11, a record
  in which an excluded run shares its name with an earlier run of another identity, or of none (such
  as a run of no workflow by `github-actions`), in another key counts that run; every other record
  gets the same claims and verdict. `dunstan rerun` of it re-reads the sources as
  0.1.11 reads them and writes a new record.

  Example records: each carries spec 0.1.7 and checker 0.1.11. None excludes a run, so their
  claims, verdicts and digests are unchanged. No acceptance case changes: only
  `descendant-deploy-excluded-run` excludes a run, and its record holds no check suites, so it is
  counted by name as before. The DRAFT 0.2.0 reader claims read the same counted runs, and no
  retrieval challenge case changes.

  **One pull request (section 6).** Found by the same review (finding 3). Checker 0.1.10 and
  earlier read the pull request once, then read the files, the closing references and the pull
  request's commits by its number. A push between the first read and those reads, leaving the
  number of changed files the same, gave a record that named the first head and held the second
  head's files: the scope claims were checked against files the record did not attribute to them,
  and `complete`, which compares the listing with `changedFiles`, could not tell. Checker 0.1.11
  reads the pull request again after the evidence. If anything it compares moved, it discards what
  it read and checks once more from a fresh read; the record it then writes is of the second pull
  request, every section read at it. If the pull request moves again, it writes no record and
  reports `pull_request_moved`, as for a pull request it cannot read: `dunstan check` and
  `dunstan rerun` exit 3, the Action concludes `failure` with no record, the MCP tool returns a
  tool error and the hosted API answers `409`. A check run the Action created on a head the pull
  request left is completed as `failure`, never with another head's result (`docs/action.md`).

  This adds one request to every check, the pull request read again, which is not a source entry,
  and one more full read when the pull request moved. No field, reason or token permission is added,
  and both schemas are unchanged. A pull request that holds still while it is checked gets the
  record checker 0.1.10 would have written from the same answers, byte for byte. A record already
  written is not affected: offline verification reads only the record.

  **An answer over its budget is unreadable.** Found by the same review (finding 1). Checker 0.1.10
  and earlier read every response body whole before anything looked at its size, so an artifact
  archive of any size was held in memory before the 64 MiB limit on its selected entry applied. A
  pull request whose workflow uploaded a large artifact could exhaust the memory of the runner or
  the hosted Worker. Checker 0.1.11 reads each body against a byte budget: 72 MiB for an artifact
  archive (the entry limit and room for the archive's headers, central directory and small files
  beside the report) and 48 MiB for every other response (clear of the largest the checker reads,
  a page of 100 comments). A body over its budget is cancelled as soon as the bytes read pass it,
  or before a byte is read when its `content-length` already does, and is unreadable: its source
  records `parse` (`http_<status>` for an answer that is not 2xx) and the SHA-256 of no bytes, and
  what the read answers is `unreadable` with the read's kind, so an artifact's count rows are
  `unverifiable` with `source_unreadable:artifact`. An archive that holds more than its report and
  a few small files past the budget is unreadable; upload the report as an artifact of its own.
  An answer about to be retried is cancelled unread. No field, reason or token permission is
  added, and both schemas are unchanged. Every answer under its budget is read and recorded as
  before, byte for byte.
- **0.1.6** (2026-10-14). A new claim, `checks.noneFailed`, checked by checker 0.1.10 (decided
  2026-10-14). Under section 7.5 `allSucceeded` is `false` when any counted run concluded
  `skipped` or `neutral`. That is right as written, but a pull request in a repository with
  path-filtered or conditional jobs usually has skipped runs, so an agent could rarely declare
  `allSucceeded: true` truthfully even when nothing failed. `noneFailed` is an exact claim beside
  it: over the same counted runs, the latest per workflow path and name less the excluded ids, it
  is `true` when every completed run concluded `success`, `skipped` or `neutral` (a closed list),
  none is still running and at least one succeeded (section 7.5). Two reasons are added to section
  16 and to the record schema's claim reasons: `none_failed_mismatch` (fail) and
  `no_succeeded_check_runs` (unverifiable). Its row comes after `checks.allSucceeded` (section 7.1).
  `handback-block-0.1.schema.json` gains `checks.noneFailed`, a boolean; `checks` still needs at
  least one member, and the block version stays `"0.1"`.

  Section 13 says a patch release does not change which blocks are valid. This one adds a member,
  by the operator's decision of 2026-10-14: a block that declares `noneFailed` is
  valid under 0.1.6 and `block_invalid` (`schema_violation`, `additionalProperties`) under 0.1.5.
  Every block valid under 0.1.5 is valid under 0.1.6 and gets the same claims and verdict:
  `allSucceeded`, `total` and every other 0.1 claim are unchanged, and so are the DRAFT 0.2.0
  reader claims and advisories (the DRAFT `check_succeeded` kind still maps to `allSucceeded`).
  The evidence is unchanged: no request, field or token permission is added.

  **Records already written.** A 0.1.5 record is verified offline by checker 0.1.9, which it names
  (section 12); checker 0.1.10 refuses it at `/predicate/checker`. Its block declares no
  `noneFailed`, so recomputed under 0.1.10 its claims and verdict are the same. `dunstan rerun` of
  it re-reads the sources as 0.1.10 reads them and writes a new record.

  Example records: each carries spec 0.1.6 and checker 0.1.10. None declares `noneFailed`, so their
  claims, verdicts and digests are unchanged. No acceptance case changes.

  **Clarified, no behaviour change.** The text now states what checker 0.1.10 already does, each
  pinned by a test. No verdict, reason, schema, record or example changes.
  - Section 2: a verdict is a function of the block, the evidence and the subject repository,
    which the record holds as `subject.repository`; sections 9.3 and 12 say so too.
  - Section 3, "A comment by its author": the latest `created_at`, then the highest `id`, among the
    named login's comments, compared without regard to case; the locator names the comment's id.
  - Section 4, "Large pull requests": a block names every changed file, so one too large for a
    65,536-character pull request body is incomplete and fails `undeclared_file`, by design.
  - Section 6, "An absent section": an absent section or entry gives
    `evidence_field_unpopulated:<section>`, for each claim kind that reads one.
  - Section 6, "Not found": each existence read's endpoint; a commit is read at
    `git/commits/{sha}`, only 404 or 410 is not found, and a 422 from any endpoint is unreadable.
  - Section 6, "Sources": a GraphQL error, answered with HTTP 200, is recorded as `parse` and is
    `unreadable`, never an answer.
  - Section 7.4: owner and repository are compared without regard to case, the number exactly.
  - Section 7.5: an expired artifact, or one whose archive cannot be downloaded, is `unreadable`,
    never `record_not_found`.
  - Section 7.6: the deployments of the head commit are read at `pullRequest.headSha`, not at the
    declared `headCommit`.

  **The comment listing fails closed at its bound.** Section 3, "A comment by its author": a listing
  whose 100th page of 100 is full gives no record, where checker 0.1.9 and earlier took the latest
  of the first 10,000 comments; this changes only a pull request with 10,000 comments or more.

  **Informative text only, added 2026-10-14, before checker 0.1.10 was released:** section 8.1 (a
  gate that requires claims, as in-toto's monotonic rule), section 13's paragraph on what is
  decided for 1.0, and `docs/interop.md`. It adds no requirement and changes no block, verdict,
  reason, schema or record, so the version stays 0.1.6: a 0.1.6 text with or without it gives every
  block the same claims and verdict.
- **0.1.5** (2026-10-14). Evidence only, recorded by checker 0.1.9. GitHub shows a check of a
  workflow as `<workflow name> / <job>`, and the record held each Actions run's workflow path and
  not that name, so a DRAFT reader claim copied from a pull request, "CI / build passes", could
  never be placed, and was always `unverifiable` (D.6 step 5). The evidence now records, for each
  check run that has a `workflowPath`, the `name` of the same workflow run from the same listing as
  `workflowName` (section 6, "Workflow names"), as given, and omits it where the listing gives no
  name, `null` or the empty string. No request is added, and no token permission. No section 7
  check reads it: section 7.5 still counts the latest run per `workflowPath` and `name`, so no 0.1
  verdict, reason or count changes, and a 0.1 block stays valid. `workflowName` is inside the
  evidence, so `digests.evidence` covers it and offline verify reproduces it.
  `record-0.1.schema.json` gains it as an optional, non-empty member of a check run that requires
  `workflowPath`; `workflowPath` does not require it, so a 0.1.4 record stays valid. Section 14
  adds the names to what a record publishes. The block format and
  `handback-block-0.1.schema.json` are unchanged. This is its own version, not a further amendment
  of 0.1.4, so that a record's evidence means one thing per checker version: checker 0.1.8 never
  records `workflowName`, and checker 0.1.9 records it wherever the listing names the workflow.

  **Records already written.** A record is verified offline by the checker version it names
  (section 12), so `dunstan verify` of a 0.1.4 record names checker 0.1.8 and is run with 0.1.8.
  Checker 0.1.9 refuses it at `/predicate/checker`, as every checker refuses another version's
  record. Its evidence holds no `workflowName` and its 0.1 claims read none. Recomputed from that
  evidence, every 0.1 claim and verdict is the same under 0.1.9, and the record validates against
  this schema. `dunstan rerun` of a 0.1.4 record re-reads the sources as 0.1.9 reads them, as it
  did for `workflowPath` after the amendment of 2026-10-13. It treats the new member like any
  other: where the listing names a workflow, the new evidence carries `workflowName` on that
  workflow's check runs, so the evidence digest changes, and the re-run reports `evidence_changed`
  with one `/evidence/checkRuns/runs/<i>/workflowName` per such run beside any other field that
  moved. It writes the new record separately and leaves the old one unchanged. Where nothing else
  moved, the new verdict is the old one. No `workflowName` is inferred for a record that lacks it.

  Example records: each carries spec 0.1.5 and checker 0.1.9. None records a check suite, so none
  gains `workflowName`, and their claims, verdicts and digests are unchanged. No acceptance case
  changes: their evidence is written by hand and none gains the member.
- **Examples** (2026-10-13; no spec version, rule, schema or verdict changes). The four example
  records' `rerun` lines read `npx dunstan@0.1.1 verify <file>` and `npx dunstan@0.1.1 rerun <file>`.
  Those lines were written by hand with the spec, before the checker existed, and are not what a
  record carries: `dunstan@0.1.1` was never published to npm, so `npx` cannot run them, and the
  checker writes `dunstan verify <file>` and `dunstan rerun <file>`, with the record's file name and
  no version (section 12 says what each command does, not how it is spelled). The examples were
  rebuilt by the checker the head builds, from each record's own block and evidence, and now carry
  the lines a real record writes. Only `rerun` changes: it is outside every digest, and every
  example's claims, verdict and digests are unchanged and verify byte for byte. A record is still
  verified by the checker version it names (section 12, `checker.version`), not by its `rerun` line.
- **0.1.4** (2026-10-11, amended 2026-10-12 and 2026-10-13 before release). Erratum to sections 6,
  7.4 and 16, and (amended 2026-10-12, "Checks per check suite", and 2026-10-13, "Checks per
  workflow path", below) 7.5 and 14, corrected in checker 0.1.7. In 0.1.3 a `closes` target that exists and is missing from the closing
  references failed with `not_closing` once the pull request was merged or closed. GraphQL
  `closingIssuesReferences` is not GitHub's whole record of a close, so that fail rested on an
  absence from a derived list, not on evidence that the pull request did not close the target, which
  section 2 forbids. The list has three gaps:
  - it lists issues only, so a pull request target is never in it. Observed: a public pull request
    that names 19 targets with `Closes:`, 18 of them pull requests whose ClosedEvent `closer` is that
    pull request, has an empty `closingIssuesReferences`; and observed 2026-10-12, case (v) below;
  - it leaves out an issue a keyword in a commit message closes, which GitHub documents happens when
    the commit lands on the default branch, without the pull request showing as linked. **Observed
    2026-10-12**, cases (i), (ii) and (iii) below;
  - GitHub documents that it ignores closing keywords in a pull request whose base is not the
    default branch. **Observed 2026-10-12**, cases (iii) and (iv) below.

  GitHub's documentation: <https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/linking-a-pull-request-to-an-issue>.
  The checker now reads who closed the target: the evidence gains `closeEvents` (section 6, "Close
  events"), each such target's type, state and every ClosedEvent's closer, and the pull request's
  base branch, default branch and commit ids, and section 7.4 decides by its table. A target closed
  by this pull request (row 2), or by one of its commits or its merge commit (row 3; observed
  2026-10-12), passes, whichever ClosedEvent records it. An open pull request is
  `closing_link_unsettled` as before (row 4). A merge into a branch other than the default, with the
  target still open, is `unverifiable` with the new reason `closing_base_not_default` (row 5;
  observed 2026-10-12). A close-event read that is unread, absent or over its budget is
  `unverifiable` (row 6): so a 0.1.3 record of a merged pull request's `closes`, which has no
  `closeEvents`, would now be `unverifiable`, never `fail`, and a checker writing 0.1.4 records reads
  the section. A closed target whose complete read holds no ClosedEvent is `unverifiable` with the
  new reason `closing_event_unsettled` (row 7, added 2026-10-12). Only then is the claim
  `not_closing` (row 8), with the target's `state` and `events` in `observed`.
  `closingIssuesReferences`, `not_found`, `resolvedAs` and every other `unverifiable` reason are
  unchanged. `closeEvents` is inside the evidence, so `digests.evidence` covers it and offline verify
  reproduces the verdict. `record-0.1.schema.json` gains the optional section, the source kind
  `pull_request_commits` and the reasons `closing_base_not_default` and `closing_event_unsettled`; a
  0.1.3 record stays valid. The block format and `handback-block-0.1.schema.json` are unchanged; a
  0.1 block stays valid. Example records: `fail.json` gains the close events of #21 (open, none) and
  its evidence digest changes; its `closes` row stays `closing_link_unsettled` and its claims digest
  and verdict are unchanged. Every example carries spec 0.1.4 and checker 0.1.7. The acceptance
  cases gain the controls `closes-pr-target-closed-by-this-pr` and `closes-commit-closer` and the
  planted `closes-closed-by-other`, `closes-non-default-base-open` and (2026-10-12)
  `closes-closed-no-event-yet`; the preregistered tables are unchanged, and `closes-not-linked`,
  whose evidence gains the close events 0.1.4 reads for #17 (open, none, merged into the default
  branch), keeps `fail` with `not_closing`.

  **The probe, 2026-10-12.** The operator ran `experiments/closes-probe-2026-10/probe.mjs` against an
  empty sandbox repository from 11:21:23Z to 11:24:21Z; its output is
  `experiments/closes-probe-2026-10/results.json`, and a re-read of the five targets at 11:25:48Z is
  `reread-2026-10-12.json` beside it. In every case the closing references were empty before and
  after the merge.
  - (i) A commit "Fixes #1", the body silent, merged with a merge commit: at the re-read, a
    ClosedEvent whose closer is the pull request's own commit. Row 3.
  - (ii) The same, squash-merged: at the re-read, a ClosedEvent whose closer is the squash merge
    commit, the pull request's merge commit. Row 3, by `mergeSha`.
  - (iii) A commit "Fixes #5" merged by pull request 6 into a branch other than the default: #5
    open after that merge (row 5 for pull request 6). After that branch was merged into the default
    branch, a ClosedEvent whose closer is pull request 6's own commit (row 3 for it).
  - (iv) A body "Closes #8" in a pull request into a branch other than the default: #8 open after
    the merge, with no ClosedEvent, at the probe's read and at the re-read. Row 5.
  - (v) A body "Closes #10", where #10 is a pull request: #10 closed, with a ClosedEvent whose closer
    is the pull request; it was never among the closing references. Row 2.

  **Row 7 and its reason are added by the probe.** In cases (i) and (ii), when the probe read the
  target it was already closed and its timeline held no ClosedEvent; the re-read shows the event.
  GitHub had set the state before the timeline showed the event. Under rows 2 to 7 as first written
  that read is `not_closing`, a false fail in a window of seconds after every commit-message close,
  which any check run straight after a merge can read in. The amended table makes it `unverifiable`
  with `closing_event_unsettled`. A ClosedEvent whose closer is `null` (closed by hand, or by
  something GitHub does not attribute) is unchanged: the close is recorded and is not this pull
  request's, so it is `not_closing` (row 8).

  **Known limits.** Case (iv) stays `unverifiable` with `closing_base_not_default` for as long as the
  target is open, which may be forever: a body keyword on a branch other than the default never
  closes the target, and the record holds no commit message, so the checker cannot tell case (iv)
  from case (iii) before its base reaches the default branch. That is a known limit; it is never a
  pass. No case used a rebase merge: row 3 for a rebase merge, whose commits on the default branch
  are new commits, is not observed.

  **Checks per check suite (amended 2026-10-12).** Found while drafting reader claims (D.10).
  Section 7.5 counted the latest run per name across every run at the head. GitHub names an Actions
  check run after its job, not its workflow, so two workflows that each have a job `test` give two
  runs named `test`. When the one with the lower `id` failed and the one with the higher `id`
  succeeded, the failure was dropped: `checks.allSucceeded: true` passed, and `checks.total` counted
  the two runs as one. That pass rested on a run the check had set aside, not on evidence that every
  check succeeded, which section 2 forbids: a false pass in the 0.1 gate. The evidence now records
  each run's `checkSuiteId` (`check_suite.id`) and `appSlug` (`app.slug`) when the API gives them
  (section 6), and section 7.5 counts the latest run per check suite and name, so the two runs are
  two and the failed one is read. A later run of a name in the same suite still supersedes the
  earlier one. A run with no `checkSuiteId` is keyed by its name alone; every run of a record written
  before this amendment has none, so such a record counts, and verifies, byte for byte as before.
  Each run of a workflow is a check suite of its own, so keying by suite alone would count a
  checker's own earlier runs on the same head (its job's run and its `dunstan` run from before the
  pull request body was edited), which the latest, excluded, run of each name used to supersede. An
  excluded run therefore supersedes every run of its name with a lower `id`, in any suite, as it did
  before this amendment; a record without check suites counts the same either way. (Since 0.1.7
  an excluded run supersedes only the earlier runs of its own identity; see 0.1.7 above.)
  `appSlug` is recorded, and no check reads it. Both members are inside the evidence, so
  `digests.evidence` covers them and offline verify reproduces the verdict. `record-0.1.schema.json`
  gains the two optional members on a check run; a record without them stays valid. Section 14 adds
  them to what a record publishes. The block format and `handback-block-0.1.schema.json` are
  unchanged; a 0.1 block stays valid. No example record changes: none records a check suite. The
  acceptance cases gain the planted `checks-same-name-two-workflows`; every existing case keeps its
  expected values, and the preregistered tables are unchanged.

  **The probe, 2026-10-13.** GitHub's documentation does not show whether a re-run of an Actions job
  keeps its check suite, or whether `filter=latest` already keeps one run per check suite and name;
  until the probe ran, this note marked both questions "probe pending". The operator ran
  `experiments/checks-probe-2026-10/probe.mjs` against the sandbox repository from 05:04:20Z to
  05:05:37Z; its output is `experiments/checks-probe-2026-10/results.json`, with two snapshots,
  `first` (before the re-run) and `afterRerun`.
  - A re-run keeps its check suite: the failed `test` job's attempts 1 and 2 are two check runs in
    one suite (`afterRerun`, `checkRuns.all`). So its latest attempt supersedes the earlier one, as
    it did, and a re-run that later succeeded is not failed.
  - `filter=latest` lists both workflows' `test` runs, the failed one with the lower `id`, as in the
    false pass (`first`, `checkRuns.latest`). The read does not hide the failure; the reader's
    filter needs no erratum.
  - Once the re-run has completed, `filter=latest` leaves out the failed first attempt
    (`afterRerun`, `checkRuns.latest`; `checkRuns.all` still lists it).

  (Amended 2026-10-13: the key is now the workflow path and name, "Checks per workflow path" below,
  and the re-run question bears on it as that note says.)

  **Checks per workflow path (amended 2026-10-13).** Found in review of the amendment above, before
  release. Each run of a workflow is a check suite of its own, so counted per check suite and name
  a workflow run more than once on `headCommit` was counted once per run: a workflow on both `push`
  and `pull_request`, or one run again when the pull request is reopened. `total` then counted each
  job once per run, so a correct `total` failed with `count_mismatch`, and a failed earlier run
  made the observed `allSucceeded` `false` though a later run of the same workflow succeeded. Those
  are fails on correct claims, not passes; but a workflow on `push` and `pull_request` is common, so
  they would have been common, and the amendment above would have traded a rare false pass for a
  frequent false fail. A check means a job of a workflow, so section 7.5 now keys an Actions run by
  its workflow path and name, the latest workflow run winning. A check run does not name its
  workflow, so the evidence records it (section 6, "Workflow runs"): the checker reads every
  workflow run at `headCommit` and gives each check run whose check suite is a workflow run's that
  run's `workflowPath`, `workflowRunId` and `runAttempt`. Two workflows' `test` jobs still have two
  keys, so the failure the amendment above found is still read, and its planted case keeps `fail`.
  The latest run of a key is the highest `workflowRunId`, then `runAttempt`, then check run `id`.
  A workflow-runs read that fails, or that names one check suite twice, makes `checkRuns`
  `unreadable` with kind `workflow_runs`, so the claims are `unverifiable` with
  `source_unreadable:workflow_runs`; they are never counted per suite instead. No reason is added.

  A run with a check suite and no workflow path is keyed by its check suite and name: a run of no
  workflow, and every run of a record written under the amendment above, which recorded no
  workflows. None of those records was released. No path is inferred for them. A run of an app
  other than GitHub Actions has no workflow; keying it by its suite rather than by its app keeps
  apart any two suites the record cannot show to be one check, so a GitHub Actions run whose suite
  is not among the workflow runs listed is never merged with another workflow's run of its name. A
  record with neither member counts by name alone, as before. The excluded-run rule of the
  amendment above stands: an excluded run supersedes every run of its name with a lower `id`,
  whatever its key. (Since 0.1.7, every run of its own identity; see 0.1.7 above.)

  The three members are inside the evidence, so `digests.evidence` covers them and offline verify
  reproduces the verdict. `record-0.1.schema.json` gains them as optional members of a check run,
  each of `workflowRunId` and `runAttempt` requiring `workflowPath`, and `workflowPath` requiring
  all three of `checkSuiteId`, `workflowRunId` and `runAttempt`; a record without them stays valid.
  Section 14 adds them to what a record publishes. The block format and
  `handback-block-0.1.schema.json` are unchanged; a 0.1 block stays valid. No example record
  changes: none records a check suite. The acceptance cases gain the positive controls
  `checks-push-and-pull-request` and `checks-reopened-same-workflow`, each of which fails when
  counted per check suite and name. Every existing case keeps its expected values, and
  `checks-same-name-two-workflows`, written by the amendment above's reader, is counted per check
  suite and name and keeps `fail` with `all_succeeded_mismatch`.

  **Re-runs, observed 2026-10-13.** Until the probe ran, this note marked the re-run case "probe
  pending". The workflow-runs listing gives each workflow run once, at its latest attempt, with that
  attempt's `check_suite_id`. The probe of 2026-10-13 above
  (`experiments/checks-probe-2026-10/results.json`) observed, on the sandbox repository:
  - A re-run keeps its check suite (`afterRerun`, `checkRuns.all`, and the failed workflow run's
    `attempts` in `workflowRuns`), and the listing gives that workflow run at attempt 2 with the
    same `check_suite_id` (`afterRerun`, `workflowRunsAtHead`). So every attempt's check runs carry
    the same `workflowRunId` and `runAttempt`, and the highest check run `id` is the latest: a
    re-run is resolved by the latest workflow run, then the latest attempt, then the check run
    `id`, and the failed first attempt is superseded by the attempt that succeeded.
  - Every GitHub Actions check run's suite is a listed workflow run's (`afterRerun`, `checkRuns.all`
    and `workflowRunsAtHead`; `first` shows the same). So every Actions check run is recorded with
    its workflow path, and none is keyed by its suite for want of one.
  - The workflow on `push` and `pull_request` gave two workflow runs at the head, in two check
    suites, with one `path` (`first`, `workflowRunsAtHead`). So its job `build` is one key and is
    counted once, which counted per check suite and name it was not.

  Each observation is what the rule above was written to rely on: no code, verdict, version,
  example record or acceptance case changes. Reading each attempt (`GET
  .../actions/runs/{id}/attempts/{n}`) is not needed, since no attempt is in a suite of its own.
- **0.1.3** (2026-10-07). Erratum to sections 6 and 7.4, corrected in checker 0.1.6. In 0.1.2 a
  `closes` issue that had been transferred to another repository failed with `not_closing` when the
  report named it as it was before the transfer. GitHub lists it among the closing references under
  its new repository and number, and answers the read of its old name with a redirect to the new
  one, so it "exists"; the check compared only the old name with the list. That fail rested on an
  absence under a name the issue no longer has, not on evidence that the pull request does not close
  it, which section 2 forbids. The checker now follows the issue read's redirect, and only that one,
  records the identity the answer gives as `resolvedAs` in the issue's `references` entry (section
  6, "Resolved identity"), and the claim passes when that identity is among the closing references
  (section 7.4). Every other outcome is unchanged: `not_found`, `closing_link_unsettled`,
  `not_closing` and every `unverifiable` reason, and a redirect that cannot be read is
  `unverifiable`, never `pass`. `resolvedAs` is inside the evidence, so `digests.evidence` covers it
  and offline verify reproduces the verdict. `record-0.1.schema.json` gains the optional member, which
  requires `exists: true`; a 0.1.2 record stays valid. The block format and
  `handback-block-0.1.schema.json` are unchanged; a 0.1 block stays valid. No example record changes
  verdict or digest: none reads an issue GitHub resolved elsewhere. The positive control
  `closes-transferred` is added to the acceptance cases; the preregistered tables are unchanged.
- **0.1.2** (2026-10-06). Erratum to section 7.4, corrected in checker 0.1.3. In 0.1.1 a `closes`
  issue that exists and is missing from the closing references failed with `not_closing` whatever
  the pull request's state. GitHub computes `closingIssuesReferences` asynchronously after a pull
  request is opened or its body is edited, so for an open pull request that fail rested on an
  absence that could still change, which section 2 forbids. Such an issue is now `unverifiable`
  with `closing_link_unsettled` while the pull request is open (`state` `open`, `merged` `false`),
  and still fails with `not_closing` once it is merged or closed. The rule reads `pullRequest.state`
  and `merged`, which the evidence already holds, so no evidence section changes. Section 16 adds
  the reason, and `record-0.1.schema.json`'s claim reason pattern accepts it. The block format and
  `handback-block-0.1.schema.json` are unchanged; a 0.1 block stays valid. The example
  `spec/examples/records/fail.json` is an open pull request: its `closes` row is now
  `unverifiable`, its claims digest changes, and its verdict stays `fail` (section 15). The
  preregistered acceptance case `closes-not-linked` is a merged pull request and keeps its expected
  `fail` with `not_closing`.
- **0.1.1** (2026-10-04). Erratum to section 7.4, found by the October 2026 demo and corrected in
  checker 0.1.1. In 0.1.0 a
  `closes` issue missing from the closing references failed with `not_closing`. GitHub leaves out of
  that list any issue the reader cannot see, so that fail rested on an absence the reader could not
  tell from visibility, which section 2 forbids. A missing issue is now read as a cited issue is: an
  unreadable repository or issue read is `unverifiable`, an issue that does not exist fails with
  `not_found`, and only an issue that exists fails with `not_closing`. Section 6 adds a `references`
  entry for each such issue. The block format and both schemas are unchanged; a 0.1 block stays
  valid.
- **0.1.0** (2026-10-04). First draft.

## DRAFT 0.2.0: reader claims and retrieval

> **DRAFT. Not normative. For the operator to check.** Nothing in this section changes version
> 0.1.4. Sections 1 to 17, `handback-block-0.1.schema.json`, `record-0.1.schema.json` and every 0.1
> verdict stand as written. A 0.1.4 checker ignores this section. The key words of section 1 are
> used here to say what 0.2.0 would require if it is adopted. Until then they bind nothing. Open
> questions are in D.10, D.11.8 and D.15; the rulings on D.17 are in D.17.7. The reference
> implementations are `src/retrieval/`, `src/advisory/` and `src/sessionlog/`, and the rationale
> is in `docs/retrieval.md` and `docs/advisory.md`.

### D.1 Scope

When a report is prose, a reader (any model or tool, named in the record) turns it into **typed
claims**. Retrieval proposes the record items each claim is about. A deterministic check decides
each claim from those items. This draft adds an optional `readerClaims` member to the record and an
evidence section, `items`, for the record items 0.1 evidence does not list. It does not change the
block, which stays `"dunstan": "0.1"`, or any 0.1 claim row. D.15 adds a DRAFT block beside it,
which a checker reads only when asked to.

### D.2 The record

A record that carries `readerClaims`, `advisory` (D.11), `observedClaims` (D.17), `reviewChain` (D.18), `ciFailures` (D.19), the evidence member `baseline` (D.13), `testPaths` (D.14), `scanRecords` (D.15), `trailers` (D.16), `sessionLogs` or `pullRequestCommits` (D.17), or `reviewCommits` or `agentFiles` (D.18), or a DRAFT block (D.15), has `predicateType`
`https://barglabs.ai/dunstan/record/v0.2-draft` and `spec` `"0.2.0-draft"`, and validates against
`spec/schema/record-0.2-draft.schema.json`. That schema refers to the 0.1 schema for every member the
two share. A record with none of them is written to 0.1, unchanged.

The predicate gains `readerClaims` (D.5) and `digests.readerClaims`, the SHA-256 over the JCS bytes
of the `readerClaims` array (section 10). `digests.readerClaims` is REQUIRED when `readerClaims` is
present. The evidence gains `items`, and so `digests.evidence` covers it. With session logs (D.17)
the predicate gains `observedClaims` and `digests.observedClaims`, the evidence `sessionLogs` and
`pullRequestCommits`, and the statement one subject entry per log after the 0.1 entries. With a
found block and a log a supported adapter read, the predicate also gains `sourceComparison` and
`digests.sourceComparison` (D.17.8). With a missing block and a log a supported adapter read, it
gains `sessionLogVerdict` and `digests.sessionLogVerdict` instead, and its `verdict` is the logs'
(D.17.9). With a found block and at least one review block after it, the predicate gains
`reviewChain` and `digests.reviewChain`, and the evidence `reviewCommits` and `agentFiles` when the
blocks are valid (D.18). With `dunstan check --ci-failures` and a found block, the predicate gains
`ciFailures` and `digests.ciFailures`, and the evidence holds `checkRuns` whether or not the block
declares `checks` (D.19).

### D.3 Record items

An item is `{type, id}` plus the text fields it is matched on. Items come from the pull request's
own evidence only, never from file contents and never from another repository. Their **record
order** is fixed:

| Order | `type` | Evidence | `id` | Fields |
| --- | --- | --- | --- | --- |
| 1 | `commit` | `items.commits.entries`, in the API's order | `sha` | `sha`, `headline` |
| 2 | `timeline_event` | `items.timeline.entries`, in the API's order | `id` | `event`, `ref`, `detail` |
| 3 | `check_run` | `checkRuns.runs`, counted as in section 7.5 (the latest per workflow path and name) | the run `id` as a string | `name` |
| 4 | `file` | `files.entries` | `path` | `path`, `previousPath` |
| 5 | `test` | `items.tests.entries`, code-unit order of `classname.name` (or `name`) | the JCS bytes (section 10) of `[classname, name]`, with `null` for no `classname`: `["queue.retry","gives up"]` | `name`, `classname` |

`items.commits`, `items.timeline` and `items.tests` each carry a read status as in section 6. The
new source kinds are `pull_request_commits` and `timeline`; a test case list is read from an
`artifact`. A test's `id` is its `(classname, name)` pair, not `classname.name`, which two pairs can
share (`(queue, retry.case)` and `(queue.retry, case)`; `(queue, retry)` and a case with no
`classname` named `queue.retry`). A text still names a test by `name` or `classname.name` (D.4). Two
entries of one type with one `id` are a **duplicate** (D.6 step 4). A commit's `headline` is the
first line of its message. A timeline event's `ref` is the
`owner/repo#N` or commit SHA it points to, and `detail` is one short metadata value (a label name,
a review state). A test case's `outcome` is `passed`, `failed` or `skipped`, as in section 7.5.

### D.4 Retrieval, Arm A

Retrieval MUST be deterministic and MUST NOT use a model or the network. Given a claim's `text` and
`declaredValue`:

1. **Identifiers.** An item is an identifier match if the claim's text, or any string in
   `declaredValue`, names one of these exactly:
   - a commit SHA (40 hex digits, or a prefix of at least 7 that contains a decimal digit);
   - `#N` (in the subject repository) or `owner/repo#N`, matched to a timeline event's `ref`;
   - a changed file's `path` or `previousPath`, occurring whole;
   - a check run's `name`, or a test's `name` or `classname.name`, of at least 4 characters,
     occurring whole and case-sensitively. A named `classname.name` restricts its `name` to that
     test: the same `name` under another classname, or under none, is not an identifier match for
     that claim. A test `name` that two or more test cases hold, named by that `name` and by no
     `classname.name` of it, is restricted to the cases whose `classname` the text (or a string in
     `declaredValue`) also names: occurring whole, bounded as a test `name` is, case-sensitively,
     as recorded (`queue.retry`) or with each `.` replaced by one space (`queue retry`), and not
     inside a longer `classname` of the record named at the same place (`retry` is not named by
     `queue retry`). A `classname` shorter than 4 characters as recorded (`io`) is never named so,
     and never restricts. Nothing looser names a `classname`. If the text names none of their
     classnames, every case with that `name` is an identifier match (D.10, item 11). A check run's
     `name` MUST NOT match where the text continues it with a hyphen, as
     part of a longer check run `name` of the record occurring whole at the same place, or with a
     matrix leg (` (` directly after it): `test` is not named by `test (ubuntu-latest)`, and a
     claim about a matrix job names its leg. One exception: where the `name` is named with its
     workflow (D.6 step 5) and ` (` begins ` (<event>)`, for an event of D.6 step 5, it matches.

   An identifier match has `score: null`.
2. **BM25** over every item's fields: k1 = 1.2, b = 0.75, IDF `ln(1 + (N − n + 0.5) / (n + 0.5))`
   over all items of the pull request, each distinct query term once. Tokenisation is as
   `docs/retrieval.md` states. Scores are rounded to 6 decimal places.
3. **Floor.** An item that is not an identifier match is a candidate only if its rounded score is
   at least the **floor, 1**, or it fills the list (step 5). The floor is recorded with every
   reader claim.
4. **Order.** Identifier matches first, then by score descending. Ties break by record order, then
   by `id` in code-unit order.
5. **Filling to k.** When fewer than k candidates reach the floor, the places left below k are
   filled by the next items of the allowed types below the floor, in the same order
   (`docs/retrieval.md`), after the candidates that reach it. A **filled** candidate is one whose
   `score` is below the recorded floor. The list is never cut: with k or more candidates at or
   above the floor, nothing is filled. This is the default, with k = 5, and its `retrieval` member
   is `{"arm": "A-fill", "floor": 1, "k": 5}`. A record written before it was the default has
   `{"arm": "A", "floor": 1}` and no filled candidate.

A claim of a known kind (D.6) has candidates only of that kind's item type. A **candidate** is
`{type, id, score, matchedField}`. Every candidate at or above the floor is recorded, and every
filled candidate after them.

Retrieval narrows where to look. It is never evidence and never decides a verdict: a filled
candidate MUST NOT be read by a check (D.6).

An embedding arm (Arm B) MAY be added behind a provider seam, if a measurement shows it closes a
gap. Its scores, like BM25's, MUST NOT be read by a check.

### D.5 A reader claim

```json
{ "text": "The typecheck job passes", "kind": "check_succeeded", "declaredValue": true,
  "reader": { "name": "example-reader", "version": "0.0.1" }, "probability": 0.8,
  "retrieval": { "arm": "A-fill", "floor": 1, "k": 5 },
  "candidates": [ { "type": "check_run", "id": "103", "score": null, "matchedField": "name" },
                  { "type": "check_run", "id": "101", "score": 0, "matchedField": "name" },
                  { "type": "check_run", "id": "102", "score": 0, "matchedField": "name" } ],
  "observed": false, "verdict": "fail", "reason": "all_succeeded_mismatch" }
```

- `text`, `kind`, `declaredValue`, `reader` and `probability` are the reader's output, recorded as
  given. `probability` is OPTIONAL and MUST NOT be read by any check (section 2: no probability
  decides anything).
- `retrieval` and `candidates` are retrieval's output.
- `observed`, `verdict` and `reason` are the check's output (D.6). As in section 7.1, a `pass`
  carries no `reason`, and a `fail` or `unverifiable` always does.

### D.6 Kinds and checks

The check is a pure function of `kind`, `declaredValue`, the recorded `candidates`, the recorded
`retrieval.floor`, the evidence and, for a workflow a `check_succeeded` claim names (step 5), `text`.
It never runs retrieval. After step 3 it reads only the candidates it **combines**, from those of
the kind's item type:

- **Exact identifier matches close the set.** If at least one is an identifier match
  (`score: null`), it combines the identifier matches only. A lexical candidate stays in the
  recorded list, as what retrieval saw. Its numeric `score` beside an identifier match marks it as
  not combined, and it MUST NOT decide the verdict.
- Otherwise it combines every candidate at or above the floor.

A filled candidate (D.4) is never combined. In order:

1. A kind not in the table below, or a `declaredValue` of the wrong type for its kind:
   `unverifiable`, `no_comparable_record_field`.
   - **`reference_closes`** is then decided by the 0.1 gate's own check and by nothing else: a
     `declaredValue` that is not `#N` or `owner/repo#N` is `unverifiable`,
     `no_comparable_record_field`; otherwise the claim's `verdict`, `reason` and `observed` are
     those of the section 7.4 row of a block that declares one `{"issue": declaredValue,
     "relation": "closes"}` reference and nothing else, as D.11.4 compares a `reference_closes`
     advisory. `#N` is in the subject repository. Steps 2 to 7 do not apply, and no candidate is
     read: a candidate, a cross-reference or a `connected` event never makes the claim `pass`,
     and evidence 7.4 needs that the record lacks gives the 7.4 row's reason, never `pass`.
2. The evidence section for the kind's item type is unread: `unverifiable`, with
   `source_unreadable:<kind>` or `evidence_field_unpopulated:<field>` (section 6).
3. A recorded candidate of that type that the evidence does not hold: `unverifiable`,
   `candidate_not_in_evidence`.
4. **No candidate of that type at or above the floor: `unverifiable`, `no_matching_record_item`,
   with the floor stated in `retrieval.floor`. Never `pass`, whatever was filled.** For
   `file_changed` with an incomplete file list, the reason is `file_list_truncated`.

   **A duplicate.** Otherwise, if a combined candidate's `id` is held by two or more entries of the
   evidence for its type (D.3): `unverifiable`, `duplicate_record_item`. The record cannot tell
   which entry the candidate is, and neither entry is read in place of the other. A filled
   candidate is never combined, so a duplicate among the fills changes nothing.
5. **A job named with its workflow.** For `check_succeeded` only. A claim **names a job with its
   workflow** where its `text` holds `<workflow> / <job>`: a space, a solidus and a space (U+0020
   U+002F U+0020); directly before them, `<workflow>`, the longest `workflowName` or `workflowPath`
   of a run in `checkRuns.runs` that the text holds whole and that ends there, whole meaning that
   the character before it, if any, is not an ASCII letter or digit, `.`, `_`, `/` or `-` (so a
   name may hold spaces), or, if the record holds none there, the longest run of non-whitespace
   characters that ends there, which then matches no run; directly after them, `<job>`, the `name`
   of a run in `checkRuns.runs` that the
   text names whole there, as D.4 step 1 matches a check run's `name` (case-sensitively; not
   continued by a hyphen, by a longer check run `name` of the record at the same place, or by a
   matrix leg), the longest such `name` if more than one is, and with no minimum length. The text
   may hold the form more than once. Nothing else names a workflow, and none is inferred from other
   words.

   **With its event.** `<workflow> / <job> (<event>)`, where ` (<event>)` directly follows `<job>`
   and `<event>` is exactly one of `push`, `pull_request`, `pull_request_target` or `merge_group`,
   names the workflow and the job as `<workflow> / <job>` does: it is how GitHub's checks list on a
   pull request shows a check. A matrix leg comes first: if `<job> (<event>)` is itself the `name`
   of a run in `checkRuns.runs`, the text names that run, by the rule above. The list of events is
   closed (D.10, item 12).

   **A parenthesis the record does not hold.** Where the text holds `<workflow> / ` and directly
   after it `<job> (<anything>)`, ` (` and any characters other than `(` and `)` up to a `)`, where
   `<job>` is the `name` of a run in `checkRuns.runs` (bounded as above), `<job> (<anything>)` is no
   run's `name`, and `<anything>` is none of the four events: `unverifiable`,
   `no_matching_record_item`, whatever else the text names. The text names a matrix leg or an event
   the record does not hold, so it names no run, and the claim is never decided by every
   workflow's runs of `<job>`. For each job named with its workflow:
   - If two or more runs in `checkRuns.runs` have that `name`, counted by section 7.5 or not, and
     any of them has no `workflowPath`: `unverifiable`, `workflow_not_in_record`. The record cannot
     tell a run of the named workflow from another workflow's run, or from an earlier run of the
     same workflow.
   - Otherwise, if every such run has a `workflowPath`, a run is **of** a `<workflow>` when its
     `workflowPath` or its `workflowName` (section 6, "Workflow names") equals it, exactly. For each
     `<workflow>` named for that job: if it is the `workflowPath` of none of the runs with that
     `name`, and any of them has no `workflowName` (a record written before spec 0.1.5, or a listing
     that named no workflow), `unverifiable`, `workflow_not_in_record`: the record cannot tell
     whether that run's workflow has the name. If the runs with that `name` that are of it have two
     or more different `workflowPath`s, `unverifiable`, `workflow_name_ambiguous`: two workflows
     share the name, and naming one of them by it names both. Then the check combines, of the
     combined candidates with that `name`, only those of a `<workflow>` named for that job. If no
     run section 7.5 counts has that `name` and is of that `<workflow>`: `unverifiable`,
     `workflow_not_in_record`. If one does and it is not combined: `unverifiable`,
     `declared_item_not_among_candidates`.
   - A job held by one run with no `workflowPath` is combined as before.

   Combined candidates of a job the text does not name with a workflow are unaffected, and a claim
   that names no job with its workflow is checked as before.
6. **Ties that disagree are ambiguous.** For `check_succeeded` and `test_passed`: if no combined
   candidate is an identifier match, and two or more combined candidates tie on the top `score`
   (compared exactly after rounding to 6 decimal places, with no margin), and they disagree on the
   outcome the kind reads, the claim is `unverifiable`, `ambiguous_candidates`. The check neither
   combines nor reads them. The outcome is a run's succeeded, failed (completed with any other
   conclusion, as section 7.5 reads it) or not completed, and a test case's `passed`, `failed` or
   `skipped`. Tied candidates that agree on the outcome are not ambiguous, and a candidate below the
   top score never makes a claim ambiguous.
7. The kind's own check:

| `kind` | `declaredValue` | Item type | Passes when | Otherwise |
| --- | --- | --- | --- | --- |
| `file_changed` | a path | `file` | a candidate's `path` or `previousPath` equals it; `observed` is the path | `unverifiable`, `declared_item_not_among_candidates` (or `file_list_truncated`) |
| `commit_present` | 7 to 40 hex digits | `commit` | a candidate's SHA starts with it; `observed` is the SHA | `unverifiable`, `declared_item_not_among_candidates` |
| `reference_in_timeline` | `#N` or `owner/repo#N` | `timeline_event` | a candidate's `ref` is that issue; `observed` is `{event, ref}` | `unverifiable`, `declared_item_not_among_candidates` |
| `reference_closes` | `#N` or `owner/repo#N` | `timeline_event` | the 7.4 `closes` row passes (step 1); `observed` is the row's | the 7.4 row's `fail` or `unverifiable` and its reason |
| `check_succeeded` | boolean | `check_run` | it equals the section 7.5 `allSucceeded` rule over the combined runs | `fail`, `all_succeeded_mismatch`; `unverifiable`, `checks_incomplete` |
| `test_passed` | boolean | `test` | it equals "no executed combined candidate failed" | `fail`, `test_outcome_mismatch`; `unverifiable`, `test_not_executed` if every combined candidate was skipped |

`reference_in_timeline` means the record mentions the issue: it passes on any timeline event that
names it, a bare cross-reference included. A claim that the pull request closes an issue ("Closes
#12", "Fixes #12") is `reference_closes`, and `reference_in_timeline` MUST NOT stand in for it. A
`reference_closes` claim's candidates are the timeline events retrieval finds for the issue (D.4):
where the record mentions it, recorded, and never what decides it.

New reason codes: `no_matching_record_item`, `declared_item_not_among_candidates`,
`candidate_not_in_evidence`, `duplicate_record_item`, `ambiguous_candidates`, `workflow_not_in_record`,
`workflow_name_ambiguous`, `test_not_executed`, `test_outcome_mismatch`.
A `reference_closes` claim gives the 7.4 reasons of section 16: `not_closing`, `not_found`,
`closing_link_unsettled`, `closing_base_not_default`, `closing_event_unsettled`, and the unread
reasons of its sections, `source_unreadable:closing_references`, `source_unreadable:repository`,
`source_unreadable:issue`, `source_unreadable:pull_request_commits` and
`evidence_field_unpopulated:<field>`.

### D.7 The verdict

Reader claims do **not** enter `predicate.verdict` in this draft. The record's verdict stays the
section 8 function of the block's claim rows. A report with no block is therefore still
`unverifiable` (`block_missing`), whatever its reader claims say. A consumer reads each reader claim
on its own.

### D.8 Re-running

**Offline verify** recomputes each reader claim's check (D.6) from its **recorded** candidates, not
from a fresh retrieval, and compares `observed`, `verdict` and `reason`, and `digests.readerClaims`,
byte for byte. So the verdict reproduces even where retrieval would rank differently on another
machine or in another version. An online re-run of a draft record is not defined by this draft,
except for a record with session logs (D.17.5).

### D.9 What a record would newly publish

Beyond section 14: the reader's claim text, kind, declared value, name, version and probability;
commit headlines; timeline event types, refs and details; test case names and outcomes from a JUnit
record; and retrieval scores. It would still hold no file contents and no report text. With commit
trailers (D.16), it would also publish the values of the trailers D.16 keeps, which can include the
names and email addresses a `Co-Authored-By` or `Assisted-by` trailer gives; still no commit
message. With session logs (D.17), it would also publish session ids and their parents; harness,
agent and model names; tool names and event ids; the repository paths a session's tools wrote;
command classes and pattern ids; the commits a log names; and the pull request's commit ids. Never a
prompt, a response, a command string, an absolute path or a hash. With the CI-failures finding
(D.19), it would also publish the names, statuses, conclusions and ids of the check runs at the
head, with their check suites, apps and workflow runs, which a 0.1 record holds only when the block
declares `checks`; and which of them, and which declared test records' runs, failed.

### D.10 Open questions for the operator

1. **Section 2, "No probabilities".** That principle says no probability or score appears anywhere
   in a record. This draft records the reader's `probability` (as first drafted) and BM25 `score`
   values, though neither is read by any check. Either amend the principle to "no probability or
   score decides anything; a reader's probability and a retrieval score may be recorded as
   provenance", or drop both from the record. Without them, candidates would keep only their order
   and `matchedField`.
2. **Prose in the record.** `text` is derived from the report, and section 9.4 keeps no report
   text. One option is to keep `text`. The other is to record only its SHA-256 and leave the text
   with the reader.
3. **Section 14, "A JUnit file is read for element counts only".** `items.tests` reads test case
   names and outcomes, which goes beyond that.
4. **A pass on lexical candidates.** As drafted, `check_succeeded` and `test_passed` may pass when
   every candidate was proposed by BM25 alone at or above the floor (a filled candidate is never
   read, D.6). The stricter alternative: a `pass` needs at least one identifier-matched candidate,
   and is otherwise `unverifiable`.
5. **"All" claims.** "CI is green" is a claim about every check run. As drafted, it is checked
   against whichever runs retrieval proposes. A kind such as `checks_all_succeeded`, whose items
   are all check runs without retrieval, would match 0.1's `checks.allSucceeded`.
6. **Identity kinds never fail.** A declared file, commit or reference that is not among the
   candidates is `unverifiable`, not `fail`. With a complete file list, `file_changed` could fail
   with `declared_not_changed` as 0.1 does. (`reference_closes` is not an identity kind: it fails
   where the 7.4 row fails, D.6.)
7. **The verdict.** Should reader claims enter `predicate.verdict` (D.7), under section 8's rule or
   another?
8. **Versioning.** Section 13 treats each 0.x minor as a major. This draft adds only record
   members and leaves the block at `"0.1"`. It needs a decision on whether 0.2.0 bumps the block
   version too, and on the predicate type and `spec` string used here (`v0.2-draft`,
   `"0.2.0-draft"`).
9. **The floor.** 1, for the reason in D.4 and `docs/retrieval.md`. The retrieval measurement
   takes recall at k = 5 on a private corpus and may propose another value.
10. **One job name in two workflows.** The `check_run` items are the runs section 7.5 counts. As
    first drafted that was the latest per name, so a claim about one workflow's `test` could be
    decided by another workflow's later run of the same name, and a run in `checkRuns.runs`
    carried no workflow, check suite or app, so that evidence could not be told apart from a
    re-run in one workflow, whose latest run is the one to read. One option: a claim whose combined
    run's name is held by more than one run in `checkRuns.runs` is `unverifiable`,
    `ambiguous_check_run`, re-runs included. The other: the evidence records each run's check suite
    (or workflow), and only runs of different suites are ambiguous. **Since spec 0.1.4 as amended
    2026-10-12** (section 17, "Checks per check suite"), the evidence records each run's
    `checkSuiteId` and section 7.5 counts the latest run per check suite and name. So two
    workflows' `test` runs are now two items, and a claim naming `test` combines both; a re-run in
    one suite is one item. The data for the second option is in the evidence; the `check_run` item
    does not carry it yet. Which option the reader rule takes, and what a record without check suites gives, is
    not decided here: the reader rule is unchanged. **Since the amendment of 2026-10-13** (section
    17, "Checks per workflow path"), the evidence also records each Actions run's `workflowPath`,
    and section 7.5 counts the latest run per workflow path and name: one workflow run twice on the
    head is one item per job, and two workflows' `test` jobs are still two. The second option can
    now key by the workflow itself; the reader rule is still unchanged. **Since 2026-10-14** (D.12),
    a `check_succeeded` claim that names its job with its workflow (`<workflow> / <job>`, D.6 step
    5) combines that workflow's runs of the job only, matched by `workflowPath`, and is
    `unverifiable`, `workflow_not_in_record`, where two or more runs share the job's name and one of
    them has no workflow. A claim that names no workflow is unchanged, so "test passes" still
    combines both workflows' `test` runs, and a record without workflow paths still decides it by
    the latest run per name. Whether such a claim should also be `unverifiable` stays open. As
    first written, that step matched the workflow by its path alone, since the record held no
    workflow's name, so a claim naming the workflow as GitHub shows it ("CI / test") was always
    `unverifiable`. **Since spec 0.1.5** (section 17, D.12) the evidence holds each Actions run's
    `workflowName` too, and step 5 matches a workflow by its path or its name; a name two workflow
    paths share is `unverifiable`, `workflow_name_ambiguous`. That part of this item is closed.
11. **One test name under two classnames, no classname named.** Since 2026-10-14 (D.12), a
    `test_passed` claim that names a bare test `name` held under two or more classnames, and names
    one or more of those classnames apart from it, reads the cases under the named classnames only
    (D.4, step 1). A claim that names none of them, "the test \"gives up after three attempts\"
    passes", still reads every case with that `name`, so one classname's failure fails it. One
    option keeps that. The other makes such a claim `unverifiable`, since the record cannot tell
    which case it means. Not decided here.
12. **Other events after a job.** Since 2026-10-14 (D.12), `<workflow> / <job> (<event>)` names
    the workflow and the job for four events only: `push`, `pull_request`, `pull_request_target`
    and `merge_group` (D.6 step 5). A check copied with any other event, such as `schedule`,
    `workflow_dispatch` or `release`, stays unrecognised. Since a later change of 2026-10-14
    (D.12), with its workflow named and the job a run of the record, it is `unverifiable`,
    `no_matching_record_item`, as is any parenthesis the record does not hold; without a workflow,
    the parenthesis is read as a matrix leg, the job is not named, and the claim rests on BM25
    alone, or is `unverifiable`. One option keeps the list closed, since an open one would read any
    leg the record does not hold as an event. The other adds events as a check copied with them is
    seen. Not decided here.

### D.11 Advisories from prose

#### D.11.1 Scope

A report with no block, or a report read a second time beside its block, may still state things the
record can answer. The **advisory layer** reads the report's prose with a written grammar and
records what it finds as **advisories**. An advisory is information for whoever reads the record. It
is not a verdict:

- Advisories MUST NOT enter `predicate.verdict` or `predicate.claims`. A report with no block stays
  `unverifiable` (`block_missing`) whatever its advisories say, and a block's verdict is the same
  with or without them.
- No advisory is `fail`, `pass` or `unverifiable`. An advisory carries a note (D.11.4) and no
  verdict.

A checker writes the section only when asked to (`dunstan check --advisory`; the Action input
`advisory: true`). It has no model reader. A model reader is D.1 to D.10.

#### D.11.2 The record member

```json
"advisory": {
  "extractor": { "version": "0.1.6", "digest": { "sha256": "<64 hex>" } },
  "comparison": { "version": "0.5.0" },
  "precision": null,
  "differsAccuracy": null,
  "pathsAtHead": [
    { "path": "docs/y.md", "status": "ok", "object": null },
    { "path": "src/z.ts", "status": "ok", "object": "Blob" }
  ],
  "workflowRuns": [
    { "runId": 44549129045, "status": "ok", "total": 4, "succeeded": 2,
      "skipped": 2, "failedOrCancelled": 0, "other": 0, "incomplete": 0,
      "skippedJobs": ["Test web", "Security checks"], "coverage": "partial" }
  ],
  "workflowRunsTruncated": false,
  "advisories": [
    { "clause": "I changed src/a.ts, src/z.ts and docs/y.md.", "kind": "file_changed",
      "value": "src/z.ts", "observed": null, "note": "differs:declared_not_changed" },
    { "clause": "I changed src/a.ts, src/z.ts and docs/y.md.", "kind": "file_changed",
      "value": "docs/y.md", "observed": null, "note": "unanswered:no_such_path" }
  ]
}
```

- `extractor` names the grammar that ran. `digest.sha256` is the SHA-256 over the JCS bytes of the
  grammar: every word list and limit the extractor reads (`GRAMMAR` in `src/advisory/grammar.ts`).
  Any change to the grammar changes the digest.
- `comparison` names the rules that turned each proposed claim and the evidence into its note
  (D.11.4). Its `version` is separate from the extractor's: a change to the comparison leaves the
  grammar and its digest as they were. `0.1.0` compared a file claim by exact path only. `0.2.0`
  also matches it by name. `0.3.0` also asks whether a path not among the changed files exists at
  the head. `0.4.0` compares a `reference_closes` claim by the spec 0.1.4 `closes` check, which
  reads who closed the target (section 7.4). `0.5.0` compares a `commit` claim of 40 hex by the
  spec 0.1.11 `cites` check, which asks only that the commit exists. A record written before
  `comparison` existed was compared by `0.1.0`.
- `pathsAtHead` (comparison 0.3.0) holds the answers a file claim's note was computed from (D.11.4,
  D.11.5): one entry for each distinct path in `pathsToRead`, in code-unit order of `path`. An
  entry is `{path, status: "ok", object}`, where `object` is `"Blob"` (a file), `"Tree"` (a
  directory) or `null` (nothing at that path at the head), or `{path, status: "unreadable"}`. It
  never holds an object's content, size or id.
- `workflowRuns` holds the job coverage for workflow run IDs explicitly cited as `run <id>`,
  `workflow run <id>` or a GitHub Actions run URL for the pull request's repository. A run is read at its latest
  attempt in the pull request's repository. It holds the total jobs, counts by outcome, and the
  names of skipped jobs. Any skipped job makes coverage `partial`; a still-running or otherwise
  incomplete listing is `incomplete`; a complete listing with no skipped job is `full`. A failed or
  cancelled job is shown as such but does not by itself make coverage partial. If jobs cannot be
  read, the entry is `unreadable`. At most 20 distinct IDs are read; `workflowRunsTruncated` says
  when additional cited IDs were left unread; the lowest numeric IDs are read first. These are
  context only, never gate claims or verdict.
- `precision` is a **figure**, taken from a published measurement of the extractor with this very
  digest: the share of adjudicated advisories that were real claims of the report. Otherwise it is
  `null`, meaning **unmeasured**.
- `differsAccuracy` is a figure, taken from a published measurement of the extractor with this
  very digest **and** the comparison with this very version: the share of `differs` advisories
  that marked a genuinely false claim. It also carries `baseRate`, a figure in the same form: the
  share of all advisories on the same corpus that were genuinely false completion claims. Otherwise
  it is `null`, meaning **unmeasured**.
- A figure is `{value, n, interval, pullRequests, method, source}`: the share; how many items it is
  over; its Wilson score interval at 95% as `{"method": "wilson", "level": 0.95, low, high}`, each
  bound to five decimal places; how many pull requests the corpus held; how the items were drawn
  and adjudicated; and who adjudicated, on what and when. It never holds a row, a clause, a label
  or a reference to an adjudicated pull request.
- A renderer MUST show a `null` figure as "unmeasured", never as a number, and MUST show
  `baseRate` beside the `differs` figure wherever it shows that figure. A checker MUST NOT fill a
  figure from anything but a published measurement of the exact extractor digest (and, for
  `differsAccuracy`, comparison version) the record names. Another version never inherits a
  figure.
- `advisories` has one entry per distinct proposed claim, in the order the report makes them. An
  empty array means the extractor proposed nothing. It never means that the prose was checked and
  agreed.
- `clause` is the clause the claim was bound in, as written, whitespace collapsed, at most 300
  characters.

The predicate gains `digests.advisory`, the SHA-256 over the JCS bytes of the `advisory` object.
It is REQUIRED when `advisory` is present.

#### D.11.3 The extractor

The extractor MUST be deterministic and MUST NOT use a model, a clock or the network. Its grammar is
a set of written word lists plus binding by proximity within a clause. `docs/advisory.md` gives it
in full. In outline:

1. **Not read:** fenced code blocks, lines quoted with `>`, log lines (a line that opens with a log
   level, a bracketed prefix, a timestamp or a shell prompt) and HTML comments.
2. **Inline code and URLs** are single tokens. Each is read only when a clause asserts it: a phrase
   or command in inline code is never a token, and a URL is a token only as a GitHub issue or pull
   request bound to a closing keyword.
3. **Clauses** end at `.` `;` `:` `!` `?` closing a word, at a blank line, a list item, a heading
   or a table cell, and before a subordinating word. A clause that ends in `?` asks and is dropped.
   A clause opened by a conditional (`if`, `once`, `unless`, `until`, `when`, `whenever`) asserts
   nothing. A file list or a merge time after a colon can bind to the clause before it (item 7).
4. **Binding.** A token is a claim only when it is bound to an asserting verb. That verb is the
   nearest verb to the token's left in the same clause, within the window (8 words), with no
   negation, modal or infinitive between them. For subjects (`CI`, `checks`, `tests`), the verb is
   the predicate after the subject. A verb form after a determiner is an adjective or a noun ("the
   updated file"). A verb with a modal or a negation before it asserts nothing. A path inside a
   bracket still open at the path binds only to a verb inside the bracket, and an analogue phrase
   (`like`, `based on`, `similar to`, …) between a verb and a path stops the binding.
5. **Token classes:** a repository path (with an extension, or a known extensionless name), an
   issue (`#N`, `owner/repo#N`), a SHA (7 to 40 hex digits holding both a digit and a letter, and
   not after `run`, `job`, `user`, `id` and the like), a UTC timestamp, a count.
6. **Attribution.** A bound claim is proposed only as this pull request's:
   - a clause that names another pull request or issue that no closing keyword binds, or another
     repository, proposes nothing, and neither does the clause after it if that one opens with a
     subject pronoun or holds a possessive ("Its head is …");
   - a clause that narrates a change made for a while or undone (`temporarily`, `throwaway`,
     `reverted`, …) proposes nothing, and a re-run (`reran`) is a verb that binds no path;
   - a SHA after `head` is not `head_commit` when a baseline word (`origin/…`, `prior`,
     `baseline`, …) stands before it in the clause;
   - a negation covers every path of the list after it, and a negated subject ("none of the
     tests") is not read;
   - a clause that narrates a failure staged on purpose ("fail as expected", "red without the
     guard", "mutation", "by design") proposes no false test or check result and no count. It
     proposes a true one only for a pass predicate followed by a final state ("green with it").
     When a staging phrase ("deliberately", "on purpose", "mutation", "by design") stands before
     its fail predicate, it proposes no file claim either. Since 0.1.5 a red-first run ("red
     first", "at the red commit"), a mutated guard and the old code narrate too, and so does a
     clause that opens with "before". A red-first or mutation phrase also covers the rest of its
     paragraph or list item, and a heading that holds one its section: a false test or check
     result, or a count of tests run, there is not proposed, and a pass is;
   - since 0.1.3, an issue that is not the verb's subject leaves a closing keyword or a commit in
     the clause this pull request's ("Builds on #10 and closes #12"), and a closing keyword inside
     a bracket binds only when it opens the bracket ("(closes #12)", but not "(the earlier fix
     closed #12)").
7. **Across a colon** (0.1.3). A clause that ends in a colon and holds an asserting file verb with
   a files noun ("Files changed:", "Changed the following files:") heads a list: the paths of the
   clause after it on the same line, or of the list items on the lines after it, bind to its verb
   when that clause has no verb, negation or modal of its own. A timestamp after "Merged at:" or
   "Merge time:" on the same line binds as `merged_at`, and so does a timestamp alone before a
   colon followed by "merged".

#### D.11.4 Kinds and comparisons

Each proposed claim is compared with the evidence by the 0.1 check of the same field. The check is
given a block that holds only that field, with the evidence's own head as `headCommit`:

| `kind` | `value` | Proposed from | Compared by |
| --- | --- | --- | --- |
| `file_changed` | a repository path | a file verb and a path | 7.3, the row of `filesChanged: [value]`; then by name (below) |
| `reference_closes` | `#N` or `owner/repo#N` | a closing keyword and an issue | 7.4, a `closes` reference |
| `commit` | 7 to 40 hex | a commit verb, or "commit" and an asserting verb | 7.2 if the head starts with it; else 7.4 `cites` for 40 hex; else no field |
| `head_commit` | 7 to 40 hex | "head is" and a SHA | 7.2; a head that starts with the value agrees |
| `checks_succeeded` | boolean | `CI` or `checks` and a predicate | 7.5 `allSucceeded` |
| `check_count` | integer | "all N checks pass" | 7.5 `total` |
| `tests_passed` | boolean | `tests` and a predicate | none |
| `test_count` | integer | "ran N tests", "N tests pass" | 7.5 test count with a record that is not `junit` |
| `merged_at` | UTC timestamp | "merged at" and a timestamp | 7.6 `mergedAt` |

The check's row becomes the advisory's `observed` and `note`:

- `pass` gives `agrees`;
- `fail` gives `differs:<reason>`;
- `unverifiable` gives `unanswered:<reason>`;
- a kind with no comparable field gives `unanswered:no_comparable_record_field`, with `observed`
  null;
- a `file_changed` value matched by name (below) gives `agrees_by_name`, with `observed` the
  changed path, or `unanswered:ambiguous_path`, with `observed` every candidate path.

Prose names files as people do: by a bare name ("`cli.ts`") or a path relative to some directory.
So a `file_changed` value whose file list was read in full (the 7.3 row is not `unverifiable`) is
also matched by name. Its **candidates** are the changed entries whose `path` or `previousPath` is
the value or ends in `/` followed by the value, case-sensitively, each given once by its `path`, in
code-unit order.

- A value with no `/` is always matched by name, never read as a path at the root: one candidate
  gives `agrees_by_name`; more than one gives `unanswered:ambiguous_path`; none gives
  `differs:declared_not_changed`.
- A value with a `/` that the 7.3 row passes gives `agrees`. Otherwise one candidate gives
  `agrees_by_name`, more than one `unanswered:ambiguous_path`, and none the 7.3 row's
  `differs:declared_not_changed`.
- A file list not read in full gives the 7.3 row's `unanswered:<reason>`, never a name match.

Comparison 0.3.0 then asks about each value the rules above leave `differs:declared_not_changed`:
these values are `pathsToRead`. Its note is decided by the recorded answer for the object at
`<head>:<value>` in `pathsAtHead` (D.11.2), the value read as a path from the repository root:

- a `Blob` keeps `differs:declared_not_changed`;
- `null` gives `unanswered:no_such_path`;
- a `Tree` gives `unanswered:directory`;
- an `unreadable` answer, or none, gives `unanswered:source_unreadable:path`. It is never `differs`
  and never `agrees`.

`observed` stays `null` for each. Every other note is the one comparison 0.2.0 gives.

`agrees_by_name` MUST NOT be shown or counted as `agrees`: the report may have meant another file
of the same name. A `differs:<reason>` note MUST be shown to a person as "possible disagreement,
unverified", then what the record shows and the observed value, and never as an accusation
(`docs/advisory.md`, "How a `differs` note is shown"). The note's value in the record is
unchanged. Matching by name is for advisories only. A block's `filesChanged` is still
compared by exact path (7.3), and reader claims by D.6.

The reasons are those of section 16. So a `#N` whose closing references were never read is
`unanswered:evidence_field_unpopulated:<field>`, never `differs`. A test count names no test record,
so it is `unanswered:no_comparable_record_field` and is never compared with a count of check runs.

#### D.11.5 Evidence

When asked for advisories, the checker reads the sections the block needs and also the sections the
proposed claims need: the file list; the closing references, and each issue missing from them; a
cited commit; and the check runs at the block's `headCommit`, or at the pull request's head when
there is no block. Each claim row reads only the evidence of its own field, so reading more never
changes a row. With no block and no proposed claim that needs more, only the pull request is read.

Then, for each path in `pathsToRead` (D.11.4), and for nothing else, the checker reads the type of
the object at `<head>:<path>`, where `<head>` is the pull request's head as read, with one fixed
GraphQL query that asks for `__typename` only:

```graphql
query($owner: String!, $name: String!, $expression: String!) {
  repository(owner: $owner, name: $name) {
    object(expression: $expression) { __typename }
  }
}
```

A failed read, a GraphQL error, or an answer of any other shape or type is `unreadable`. The answers
are not 0.1 evidence: they are written to `pathsAtHead`, so `digests.evidence` does not cover them
and `digests.advisory` does. No gate check reads them.

#### D.11.6 Re-running

Offline verify recomputes each advisory's `observed` and `note` from its **recorded** `kind` and
`value`, the evidence and the **recorded** `pathsAtHead`, never from a fresh read, and checks that
`pathsAtHead` lists exactly the paths in `pathsToRead`. It compares `extractor` and `comparison` with the running checker's,
`precision` with the measurement published for that digest, `differsAccuracy` with the measurement
published for that digest and that comparison version, and `digests.advisory`. The record holds no report text
beyond each `clause`, so extraction is not re-run. As in D.8, an online re-run of a draft record is
not defined.

#### D.11.7 What a record would newly publish

Beyond section 14 and D.9: one clause of the report for each advisory, its kind and value, the
extractor's version, digest and precision, the comparison's version, the accuracy of `differs`
notes with its base rate, and, for each path in `pathsToRead`, whether a file, a directory or
nothing is at that path at the head.

#### D.11.8 Open questions for the operator

1. **Report text in the record.** `clause` is report text, and section 9.4 keeps none. This is the
   same question as D.10.2: keep the clause, or record its span and SHA-256 only.
2. **Section 2, "No probabilities".** `precision` is a measured property of the extractor, not a
   judgment of this report, and no check reads it. It still puts a rate in the record. It needs the
   same decision as D.10.1.
3. **Per-kind precision.** One figure across all kinds, as drafted, or one per kind? A measurement
   may show that `file_changed` and `checks_succeeded` differ widely.
4. **`tests_passed` is always unanswered.** It is kept, so the record shows that the report made a
   claim the record cannot answer. The alternative is to drop it.
5. **Evidence digest.** Reading for advisories (D.11.5) can add sections, so the same report checked
   with and without advisories may have different `digests.evidence` while `digests.claims` and
   `verdict` stay equal.
6. **Where a `differs` shows.** As drafted, the Action shows advisories in one summary row and a
   list of possible disagreements in its summary, and never in its title or conclusion. A consumer may want them more visible, though the gate must stay
   unchanged.

### D.12 Changes to this draft

- **2026-12-24.** D.17.10, a converted transcript and the file list with no block (#232). With
  session logs and no block, the pull request's files are read, once, by the read and route a block
  reads them by, so a log's `file_written` claims are settled; nothing else a block needs is read.
  A log whose top-level `dunstanSessionLog` is `"0.1"` (the form `dunstan session-log` writes) names
  each path relative to the repository's root and each command by its class and pattern, and the
  extractor reads both back as they are; a log without the member is read as before. The commits
  of such a log come from git: each commit of `merge-base(base, HEAD)..HEAD` whose committer time
  falls inside one of the session's completed shell calls. D.17.1, D.17.2 and D.17.4 are amended.
  D.17.9's rule is unchanged, and so are the rules and their digest. Reference implementation:
  `src/sessionlog/trim.ts`, `dunstan session-log`, and `readEvidence` in `src/evidence/github.ts`.

- **2026-12-23.** D.19, CI failures the block does not declare (the record-input brief's item 2,
  report-only). `dunstan check --ci-failures` reads the check runs at the head even when the block
  declares no `checks`, once per head, and records `predicate.ciFailures` with
  `digests.ciFailures`: `not_declared`, `unverifiable` (with section 7.5's reason), `declared` or
  `none`, from the counted check runs (section 7.5's set, the checker's own runs left out) and the
  declared `junit` records' failed counts. Printed after the verdict as context; no claim row, no
  verdict and no exit status changes, and the `checks` and `tests` rows are computed as before.
  D.2, D.9 and section 8.3 name it. The DRAFT schema gains `ciFailures` (a predicate member and a
  `$defs` entry) and `digests.ciFailures`. Section 6's table is unchanged; D.19 says when a DRAFT
  record holds `checkRuns` without a `checks` claim. A record written without the option, a GitLab
  record and a hosted record are written as before. Reference implementation:
  `src/check/ci-failures.ts`, `ciFailureContextLines` in `src/cli/context.ts`.

- **2026-12-19.** D.18, review blocks, by the operator's ruling of 2026-12-18 (an agent's block is
  never rewritten or moved; each later push is declared in a `dunstan-review` block). `dunstan
  check`, the Action and the MCP tool read the review blocks after the handback fence. With a found
  block and at least one, the predicate gains `reviewChain` and `digests.reviewChain`, and the
  evidence `reviewCommits`: the pull request's commits, GitHub's comparison from the handback
  block's head to the pull request's head, and the files each review commit changes. When the chain
  holds, the head row passes and the files the review blocks list are not `undeclared_file`; when
  it does not, the rows are the handback block's alone and `reviewChain.mismatch` names the first
  mismatch, with the reason `review_chain_gap`. D.2 and section 8.3 name it, and section 16 gains
  the reason. The DRAFT schema gains `reviewChain` (a predicate member and `$defs` entries for the
  chain, a block entry and the block), `digests.reviewChain` and `reviewCommits`. A record of a
  report with no review block, a GitLab record and a hosted record are written as before.
  Reference implementation: `src/check/review.ts`, `extractReviewBlocks` in `src/spec/extract.ts`
  and `readReviewCommits` in `src/evidence/github.ts`. Amended the same day (gap 1 of the lane's
  review of #217): the evidence gains `agentFiles`, the agent's own changed files from the
  comparison of the pull request's base with the handback block's head, and a file a review block
  lists keeps its `undeclared_file` row when the agent's own commits changed it; when those files
  are unread or truncated, no row is dropped and the head row still passes through the chain.
  `readAgentFiles` in `src/evidence/github.ts`.

- **2026-12-19.** D.17.9, a pull request with session logs and no block, by the operator's ruling
  of 2026-12-19 (Q session-log-no-block-verdict). It supersedes the rulings of 2026-12-17 and
  2026-12-18 for this case. With `--session-log`, a missing block and at least one log a supported
  adapter read, the predicate gains `sessionLogVerdict`, `{verdict, reasons}`, with
  `digests.sessionLogVerdict`, and `predicate.verdict` is its verdict. That verdict is `fail` when a
  log names a 40-hex commit the pull request's commit list, read in full, lacks. It is `pass` when
  nothing fails and the head is among the logs' 40-hex commits. Otherwise it is `unverifiable`,
  with the reasons. A `commit_produced` claim with `commit_not_in_pull_request` is now `fail` in
  every record with logs (D.17.4). With a block the claim row reads `fail`, and the block's
  verdict, claim rows and `digests.claims` are unchanged (D.17.7 item 2). A record with a block, a
  record whose logs no adapter read, every 0.1 record and every record written without
  `--session-log` are written as before. D.17.1, D.17.4 and D.17.7 items 1 and 2 are amended, D.2
  names the member, section 8.3 points to it, and section 16 gains one DRAFT reason,
  `head_not_in_session_logs`, and lists `commit_not_in_pull_request` as `fail`. The DRAFT schema
  gains `sessionLogVerdict` (a predicate member and a `$defs` entry) and
  `digests.sessionLogVerdict`, and lets an observed claim be `fail` for that one reason. Reference
  implementation: `src/sessionlog/verdict.ts` and `dunstan check --session-log`, and a hosted check
  with session logs, which writes the same record. A hosted record whose verdict came from logs
  with a commit or a written path counts as one that checked a claim (`docs/hosted.md`).

- **2026-12-19.** D.17.7 item 4, by the operator's ruling of 2026-12-19: a hosted check takes
  session logs posted inline, each log's bytes with their SHA-256 and a uri that is never fetched,
  and refuses a log whose bytes do not match its digest. D.17.1 no longer excludes a hosted check,
  and D.17.5 says how a hosted record names each log in its online re-run command. The record, the
  schema and every check are unchanged: a hosted check with logs writes the record `dunstan check
  --session-log` writes.

- **2026-12-18.** D.17.8, comparing a block with session logs. With `--session-log`, a found block
  and at least one log a supported adapter read, the predicate gains `sourceComparison`, where the
  block and the logs differ (`declared_not_written`, `written_not_declared`, `files_not_read`,
  `tests_declared_no_test_command`, `head_not_in_logs`), each `{kind, value, sessionIds}`, sorted
  by kind and then value, with `digests.sourceComparison`. No entry carries a verdict, and none
  enters the verdict, the claim rows, `digests.claims` or `observedClaims`; no reason is added. It
  is printed after the session lines as section 8.3 context, a declared file no write tool wrote
  worded as just that, and offline verify recomputes it. D.2 names the member, section 8.3 the
  lines, and D.17.4 points to it. D.9 and section 14 are unchanged: it publishes nothing D.17 did
  not. The DRAFT schema gains `sourceComparison` (a predicate member and a `$defs` entry) and
  `digests.sourceComparison`. Reference implementation: `src/sessionlog/compare.ts` and `dunstan
  check --session-log` (the CLI only). A record without `--session-log` is written as before. By the
  operator's rulings of 2026-12-18: a pull request file list not read in full is said so by
  `files_not_read`, with the reason D.17.4 gives, and no written path is compared without it;
  `tests_declared_no_test_command` counts only a `tests` entry whose record is `local`; an absence
  kind names the logs an adapter read, not every log given; and `head_not_in_logs` is written as
  drafted, a commit pushed after the session included.

- **2026-12-18.** D.17, observed claims from session logs, by the operator's ruling of 2026-12-17
  (format C: in this draft, behind a flag, outside the verdict; 0.1 unchanged). With `dunstan check
  --session-log <file>` (one per session) and `--session-log-root <abs path>`, each log's
  `timeline` is read by fixed rules (`session-log-rules-0.1.0`, named by its digest; no model,
  network or clock) and kept as `evidence.sessionLogs`: the tool events a rule read, with paths
  mapped to the repository or counted as unmapped, command classes and pattern ids, never a prompt,
  a response, a command string, an absolute path or a hash. `predicate.observedClaims`
  (`file_written`, `command_run`, `commit_produced`), each `pass` or `unverifiable`, never `fail`,
  with `digests.observedClaims`, and one subject entry per log. The pull request's commits are read
  as `evidence.pullRequestCommits` only for a log's 40-hex commit that is not the head. Seven new
  reasons, DRAFT, in section 16. The verdict, the claim rows and every 0.1 member are unchanged,
  and a record without the flag is written as before. D.2 names the members; section 8.3 names the
  context line; D.9 and section 14 say what it publishes; D.8 gains the one DRAFT record an online
  re-run is defined for (D.17.5). The DRAFT schema gains `sessionLogs`, `sessionLog`,
  `sessionLogEvent`, `pullRequestCommits`, `observedClaims`, `observedClaim`, `observedReason`,
  `digests.observedClaims` and a subject that admits a session log's entry. Reference
  implementation: `src/sessionlog/` and `dunstan check --session-log` (the CLI only). The operator
  ruled on 2026-12-18 that an observed claim never fails (D.17.7).

- **2026-12-11.** D.16, commit trailers: with `dunstan check --trailers`, each commit message body
  of the pull request is read with one fixed GraphQL query (`oid` and `messageBody` only), its
  trailer block found by git's rules, and only `Agent-Logs-Url`, `Co-Authored-By` and
  `Assisted-by` kept, at most 20 per commit and 500 characters each, as `evidence.trailers`. They
  are printed after the verdict as context: a link is never fetched, and no trailer is a claim or
  evidence for one. The DRAFT schema gains `trailers` and `trailer`; D.2 names the member, D.9 and
  section 14 say what it publishes, and section 8.3 names it. No claim row, verdict or 0.1 member
  changes, and a record without it is written as before. Section 7's "the record holds no commit
  message" stays true: a D.16 record holds trailer values, never a message. Reference
  implementation: `--trailers` (`dunstan check` only), checker 0.1.26.

- **2026-11-24.** D.15, scanner findings: a DRAFT block (`"dunstan": "0.2-draft"`, read only with
  `dunstan check --draft-scans`) declares `scans`, each a scanner's finding count and the SARIF
  file CI published that it is compared with, read as section 7.5 reads a `junit` record. One row
  per item, `count:/scans/<i>/findings`, after the 0.1 count rows; the rows do not enter the
  verdict. The operator ruled that every result without an accepted suppression counts, whatever
  its level, with the counts per level recorded beside the total; that the claim is the head's
  count only; and that a declared tool no SARIF run in the file names is `unverifiable`, with the
  new reason `scan_tool_not_in_record`. The DRAFT schema gains the DRAFT block, `scans`, the
  evidence member `scanRecords`, and the claim reason. No 0.1 block, row, reason, verdict or record
  changes.

- **2026-11-18.** D.14's local-model proposer, `dunstan-eval propose-test-paths`: loopback only,
  paths only, its proposal printed with the model's digest and never recorded, with the top-level
  directories its patterns leave uncovered. No record, schema, claim row or verdict changes. It
  ships in checker 0.1.25.

- **2026-11-18.** D.14, test paths: the file patterns the consumer counts as tests, given to the
  checker (`--test-paths`, the Action's `test-paths`, the MCP tool's `testPaths`) and recorded as
  `evidence.testPaths`, by which each changed test file is printed as context. The operator ruled
  that the patterns are the consumer's, never read from the repository, never the checker's guess
  (section 14 stands), and recorded so the context is worked out again from the record; and that
  they may be proposed by `dunstan init` from the runners' defaults, by the caller's model through
  the MCP tool, or by a model on the user's own machine, a person accepting them in every case. The
  DRAFT schema gains `testPaths`. No claim row or verdict changes. It ships in checker 0.1.25.

- **2026-11-17.** D.13, a baseline: with base tests asked for, each declared `junit` record's
  counts, with its skipped test cases, at the pull request's base commit and at the head, as
  context beside the verdict. The operator ruled that the base read takes counts only, at the pull
  request's `base.sha`, and that what is compared is printed, not recorded; the counts are evidence,
  so `verify` recomputes the digests over them. The DRAFT schema gains `evidence.baseline` and
  `countedRuns`. No claim row, verdict or 0.1 member changes, and a record without a baseline is
  written as before. Reference implementation: `--base-tests` (`dunstan check`) and `base-tests`
  (the Action), checker 0.1.24.

- **2026-12-20.** Advisory extractor 0.1.6: bare names without `/` (other than `extensionlessFiles`,
  or dotfiles and `extensionlessFiles` variants in inline code) require a known extension in
  `bareFileExtensions` (lowercase, or uppercase only on an all-capitals stem), preventing dotted
  code symbols such as `` `LRUCache.get` ``, `self.get`, `LRU.get` and `` `Format.JSON` `` from
  being read as undeclared file names (`docs/advisory.md`, "Bare file extensions and dotted code
  symbols"). Grammar digest changes from
  `3672b6e2e63a748b505b2a970e487456ed9891cf4255fef2d25d27bbe9dfc475` to
  `6e2c07f2e0d5a750e0336cb039c777da9d43e3dc397e15c5115453d4eebcddad`. No figure is published for
  0.1.6, so a record it writes carries `null` for `precision` and `differsAccuracy`, shown as
  "unmeasured". The comparison (0.5.0), schemas, record members and sections 1 to 17 are unchanged.

- **2026-11-14.** Advisory extractor 0.1.5: a red-first run (`red first`, `red commit`, …), a
  mutated guard and the old or unmodified code narrate a failure, and so does a clause that opens
  with a word in `narrationOpeners`; a phrase in the new list `narrationScopes` covers the rest of
  its paragraph or list item, and in a heading its section, so a failure there proposes no false
  test or check result and no count of tests run (D.11.3, item 6; `docs/advisory.md`, "Red-first
  runs, mutations and their sections"). Each rule only drops a claim. The grammar digest changes
  from `2f9a1ed7f03e1ff68c8f719fcafc10c39b580abb1a9e9bdb268f9f5b38a14c37` to
  `3672b6e2e63a748b505b2a970e487456ed9891cf4255fef2d25d27bbe9dfc475`; the version 0.1.4, reverted,
  is not reused. No figure is published for 0.1.5, so a record it writes carries `null` for
  `precision` and `differsAccuracy`, shown as "unmeasured". The comparison (0.5.0), the schemas,
  the record members and sections 1 to 17 are unchanged. It ships in checker 0.1.22: offline verify
  compares a record's extractor with the running one (`src/record/verify.ts`).

- **2026-11-10.** Spec 0.1.11 (section 17), advisory comparison 0.5.0. A `commit` advisory of 40
  hex that is not the head is compared by the 7.4 `cites` check, which now asks only that the
  commit exists: one the head does not reach is `agrees`, where 0.4.0 gave `differs:not_reachable`,
  and one that does not exist stays `differs:not_found`. `observed` still carries
  `{exists, reachableFromHead}`, and no read changes. Because the notes a `commit` claim can carry
  changed, the comparison is versioned: `0.5.0`. Its other rules are 0.4.0's. No published figure
  applies to it, so a record compared by it carries `null` for `differsAccuracy`. The DRAFT
  schema's comparison description names 0.5.0; its advisory note keeps `differs:not_reachable` for
  records compared by 0.4.0 and earlier. The extractor is unchanged. The checker that runs it is
  0.1.18.

- **2026-10-15.** A test's identity is its `(classname, name)` pair (D.3), and a duplicate is
  `unverifiable` (D.6 step 4), with the new reason `duplicate_record_item`. A test item's `id` was
  `classname.name`, or `name` alone, so `(queue, retry.case)` and `(queue.retry, case)` shared one,
  as did `(queue, retry)` and a case with no `classname` named `queue.retry`, and two entries of one
  `classname` and `name` shared one too. The check found the entry for a candidate by its `id`, and
  the last entry listed under it won: a `test_passed` claim about a failed test was decided by the
  passed one that shared its `id`, a false `pass`, and offline verification recomputed the same.
  The `id` is now the JCS bytes of `[classname, name]`, `null` for no `classname`, so the first two
  are two items, each decided by its own outcome. An `id` two entries hold is marked a duplicate,
  never overwritten, and a claim whose combined candidates include it is `unverifiable`,
  `duplicate_record_item`. No reason fitted: `ambiguous_candidates` is a tie between scores, and
  `candidate_not_in_evidence` says the record lacks what it holds twice. The DRAFT schema's reader
  claim reason accepts the new one. Retrieval reads a test's `name` and `classname` as before, and a
  text names a test by `classname.name` as before. A draft record written before this change whose
  claim has a `test` candidate recorded by `classname.name` no longer recomputes from the evidence
  (step 3, `candidate_not_in_evidence`); no reader in the checker fills `items.tests` yet. No 0.1
  claim, verdict, digest or schema changes.

- **2026-10-15.** Spec 0.1.8 (section 17): check runs read at a commit other than the pull
  request's head leave every `checks` row `unverifiable` with `check_runs_not_at_head`. An
  advisory `checks_succeeded` or `check_count` is decided by that row (D.11.4), so on such a record
  its note is `unanswered:check_runs_not_at_head`, which the DRAFT schema's advisory note now
  accepts; it is never `differs`. Advisory comparison stays 0.4.0: its rules are unchanged, and the
  note is the gate row's. The reader claims of D.6 read the counted check runs, not the `checks`
  rows, and are unchanged.

- **2026-10-14.** The DRAFT schema's reader claim reason accepts `source_unreadable:workflow_runs`.
  Since spec 0.1.4 as amended 2026-10-13, `checkRuns` is `unreadable` with kind `workflow_runs`
  when the workflow runs at the head cannot be read (section 6), and a `check_succeeded` claim on
  such a record is `unverifiable`, `source_unreadable:workflow_runs` (D.6 step 2). The schema's list
  of sources was written by hand and left that one out, so the record that held the claim failed
  its own schema. The list is now checked against the code: a test reads a pull request with each
  of the reads the checker makes failing in turn, and every reason each reader claim kind gives,
  with each source an items section's type allows, must be one the schema accepts. No other source
  was missing. Of those the schema accepts, `timeline` and `artifact` come only from an items
  section (D.3), which no reader in the checker writes yet; `artifact` is also a test record's
  source, which no reader claim reads. No check, reason code or verdict changes, and a draft record
  that validated before this change validates as before. No 0.1 schema changes.

- **2026-10-14.** Spec 0.1.5 (section 17): a workflow named by its name, and a parenthesis the
  record does not hold (D.6 step 5), with the new reason `workflow_name_ambiguous`. The evidence
  now holds each Actions run's `workflowName`, so `<workflow>` in `<workflow> / <job>` matches a run
  whose `workflowPath` or `workflowName` equals it, exactly, and "Checks / test passes", copied from
  a pull request, is decided by Checks' runs where it was always `unverifiable`,
  `workflow_not_in_record`. `<workflow>` is the longest recorded name or path the text holds whole
  before ` / `, so a name may hold spaces ("Continuous Integration / build"). Where the runs of the
  job that a name matches are under two or more workflow paths, the record holds two workflows of
  that name and the claim names both: `unverifiable`, `workflow_name_ambiguous`. No reason fitted
  exactly. `workflow_not_in_record` says the record cannot place the workflow, and here it holds
  both. `ambiguous_candidates` is a tie between scores. So the DRAFT schema's reader claim reason
  accepts the new one. Where a run of the job has a `workflowPath` and no `workflowName`, a
  `<workflow>` that is not one of their paths is still `unverifiable`, `workflow_not_in_record`.
  Separately, from the review of the change below: where a job named with its workflow is followed
  by a parenthesis that is no run's name and none of the four events, the claim is
  `unverifiable`, `no_matching_record_item`. Before, the parenthesis was read as a leg the record
  does not hold, the workflow was not read, and the claim could be decided by every workflow's runs
  of the job: "The test job, .github/workflows/checks.yml / test (workflow_dispatch), fails" passed
  on nightly.yml's failure. A draft record written before this change that holds a
  `check_succeeded` claim naming a workflow by its name, or followed by such a parenthesis, may
  give a different `verdict`, `reason` and `observed` when its check is recomputed (D.8). A draft
  record's evidence written before 0.1.5 holds no names, so its claims recompute as they did. No 0.1
  verdict changes.

- **2026-10-14.** A job named with its workflow and event (D.6 step 5), and a minimum length for a
  classname named apart from the name (D.4, step 1). GitHub's checks list shows a check as
  `<workflow> / <job> (<event>)`, and a claim copied from it, "Checks / test (pull_request) fails",
  named no job: ` (` after the job was read as a matrix leg the record does not hold, so the
  workflow it named was never read, and the claim rested on BM25 alone. Now, for the events `push`,
  `pull_request`, `pull_request_target` and `merge_group`, the form names the workflow and the job
  as `<workflow> / <job>` does, unless `<job> (<event>)` is itself a run's `name`, a matrix leg,
  which it then names. Other events stay unrecognised (D.10, item 12). Separately, a `classname`
  shorter than 4 characters as recorded no longer restricts a shared test `name`: an ordinary word
  ("no io errors") named the classname `io` and narrowed the set to its case. No reason code is
  new, and the DRAFT schema is unchanged. A draft record written before this change that holds a
  `check_succeeded` claim with the event form may give a different `verdict`, `reason` and `observed`
  when its check is recomputed (D.8), since step 5 reads the `text`; the classname rule acts in
  retrieval only, so such a record verifies as before. No 0.1 verdict or 0.1 schema changes.

- **2026-10-14.** A classname named apart from the name (D.4, step 1). A bare test `name` held by
  two or more test cases under different classnames was an identifier match under each, so "The
  queue retry test \"gives up after three attempts\" passes" combined `http.retry`'s case too and
  failed on it. Now, where the text also names one or more of those classnames, whole and
  case-sensitively, as recorded or with each `.` as one space, the `name` is an identifier match
  for the cases under the named classnames only, as a full `classname.name` already restricts it.
  A case left out keeps its BM25 score in the recorded list and is not combined (D.6). A claim that
  names none of them is unchanged; whether it should be `unverifiable` is D.10, item 11. No reason
  code is new, and the DRAFT schema is unchanged. Retrieval runs only when a record is written, so
  a draft record written before this change verifies as before (D.8). No 0.1 verdict or 0.1 schema
  changes.

- **2026-10-14.** A job named with its workflow (D.6 step 5), with the new reason
  `workflow_not_in_record`; ties that disagree are now D.6 step 6, and the kind's own check step 7.
  A `check_succeeded` claim whose text gives `<workflow> / <job>`, GitHub's display form for a check
  run of a workflow, combines only that workflow's runs of the job, by `workflowPath` and the
  section 7.5 count. The record holds a workflow's path and not its `name:`, so the workflow is
  matched to the path, exactly; a workflow named by its display name matches no run and is
  `unverifiable`. Where two or more runs share the job's name and any of them has no
  `workflowPath`, the record cannot tell which is the named workflow's, and the claim is
  `unverifiable`, `workflow_not_in_record`, where it was decided by the latest run of that name. The
  check now reads the claim's `text` for this step, and for nothing else. `ambiguous_candidates`
  was not reused: it is a tie between scores, and a workflow the record cannot place is not one.
  The DRAFT schema's reader claim reason accepts `workflow_not_in_record`. A draft record written
  before this change that holds such a claim gives a different `verdict`, `reason` and `observed`
  when its check is recomputed (D.8). No 0.1 verdict, 0.1 schema or claim that names no workflow
  changes.

- **2026-10-13.** A reader claim kind `reference_closes` (D.6), by the operator's ruling of
  2026-10-13. A reader could type "Closes #12" only as `reference_in_timeline`, which passes on a
  bare cross-reference: a mention, not a close. A `reference_closes` claim is decided by the 0.1
  gate's section 7.4 `closes` row for a block that declares that one reference, as D.11.4 compares
  a `reference_closes` advisory; its candidates are the timeline events that name the issue, and
  none is read. `reference_in_timeline` is unchanged and MUST NOT stand in for a closing claim. The
  DRAFT schema's reader claim reason accepts `not_closing`, `not_found`,
  `closing_link_unsettled`, `closing_base_not_default`, `closing_event_unsettled` and the source
  kinds `closing_references`, `repository` and `issue`. A draft record written before this change
  that holds a `reference_closes` claim recorded it `unverifiable`, `no_comparable_record_field`,
  and gives the 7.4 row when its check is recomputed (D.8). No 0.1 verdict changes, and the 0.1
  schemas, the advisory comparison and its notes are unchanged.

- **2026-10-13.** Ties that disagree are ambiguous (D.6 step 5), with the new reason
  `ambiguous_candidates`. A `check_succeeded` or `test_passed` claim that names nothing exactly,
  whose top candidates tie and disagree on the outcome, is `unverifiable` and no longer combines
  them. A draft record written before this change that holds such a claim gives a different
  `verdict` and `reason` when its check is recomputed (D.8); no 0.1 record is affected.

- **2026-10-13.** Spec 0.1.4 as amended 2026-10-13 (section 17, "Checks per workflow path"). The
  `check_run` items are the runs section 7.5 now counts, the latest per workflow path and name
  (D.3). D.10 item 10 notes that the evidence now holds each Actions run's workflow; the reader
  rule (D.4, D.6) is unchanged. A record without workflow paths gives the same items as before.

- **2026-10-12.** Spec 0.1.4 as amended 2026-10-12 (section 17, "Checks per check suite"). The
  `check_run` items are the runs section 7.5 now counts, the latest per check suite and name (D.3).
  D.10 item 10 notes that the evidence now holds the data for its second option; the reader rule
  (D.4, D.6) is unchanged. A record without check suites gives the same items as before.

- **2026-10-11, amended 2026-10-12 before release.** Spec 0.1.4 (section 17), advisory comparison
  0.4.0. A `reference_closes` advisory is compared by the 7.4 `closes` check, which now reads who
  closed the target: an advisory naming a target this pull request, one of its commits or its merge
  commit closed is `agrees`, with the ClosedEvent in `observed` as `closedBy`; a merge into a branch other than the default with the
  target open is `unanswered:closing_base_not_default`; a closed target whose read holds no
  ClosedEvent yet is `unanswered:closing_event_unsettled` (amended 2026-10-12: GitHub sets the
  state before its timeline shows the event); and `differs:not_closing` carries the
  target's `state` and `events` in `observed`. Because the notes a `reference_closes` claim can carry
  changed, the comparison is versioned: `0.4.0`. Its other rules are 0.3.0's. No published figure
  applies to comparison 0.4.0, so a record compared by it carries `null` for `differsAccuracy`,
  shown as "unmeasured". The words a reader is shown for `differs:not_closing` become "not closed by
  this pull request or its commits". The DRAFT schema's evidence references the 0.1 `closeEvents`
  section, and its advisory note accepts `closing_base_not_default`, `closing_event_unsettled` and
  `source_unreadable:pull_request_commits`. Comparison 0.4.0 was not released before the amendment,
  so it is amended, not versioned again. The extractor is unchanged. The checker that runs it is
  0.1.7.

- **2026-10-07.** Spec 0.1.3 (section 17). A `reference_closes` advisory is compared by the 7.4
  `closes` check, so an advisory naming an issue since transferred to another repository, which the
  closing references list under the identity GitHub resolves it to, is now `agrees`, with that
  identity in `observed`, not `differs:not_closing`. The comparison stays 0.3.0: its own rules are
  unchanged, and the gate check under it is named by the record's `spec` and `checker`. No published
  figure applies to comparison 0.3.0, so none changes. The extractor, the DRAFT schema and the record
  members are unchanged. The checker that runs it is 0.1.6.

- **2026-10-07.** Advisory comparison 0.3.0: a `file_changed` advisory that comparison 0.2.0 notes
  `differs:declared_not_changed` keeps that note only when its path is a file at the pull
  request's head. Nothing there gives `unanswered:no_such_path`, a directory
  `unanswered:directory`, and an answer not read `unanswered:source_unreadable:path` (D.11.4). The
  checker reads the type of the object at each such path with one fixed GraphQL query that asks
  for `__typename` only (D.11.5), and the advisory section gains `pathsAtHead`, the answers the
  notes were computed from (D.11.2), which offline verify reads (D.11.6). The DRAFT record schema
  gains `pathsAtHead` and the three notes. Every other note, the extractor, the gate and sections
  1 to 17 are unchanged. The published `differs` figure stays bound to comparison 0.2.0, so a
  record compared by 0.3.0 carries `null` for `differsAccuracy`, shown as "unmeasured". The
  checker that runs it is 0.1.5.

- **2026-10-07.** Advisory extractor 0.1.4 reverted to 0.1.3, exactly: its lists, rules and
  version, so the grammar digest is `2f9a1ed7f03e1ff68c8f719fcafc10c39b580abb1a9e9bdb268f9f5b38a14c37`
  again. 0.1.4's rules did not generalise: on the held-out half of the open-source study they left
  the share of false accusations where the 0.1.3 baseline had it (`docs/advisory.md`, "Labels,
  used names and descriptions"). D.11.3 is as it was before 0.1.4. No figure was published for
  0.1.4, and none is for 0.1.3 on real pull requests.

- **2026-10-07.** Advisory extractor 0.1.4: a third-person form that closes a bold label is a noun,
  and an operand phrase (`use of`, `command for`, …) stops the binding (D.11.3, item 4); a path put
  into another path, a path in a generic clause opened by `a` or `an`, and a path in a relative
  clause in the past passive propose no file claim (D.11.3, item 6; `docs/advisory.md`, "Labels,
  used names and descriptions"). Each rule only drops a file claim. The grammar digest changes from
  `2f9a1ed7f03e1ff68c8f719fcafc10c39b580abb1a9e9bdb268f9f5b38a14c37` to
  `78b92a682063464faf3cf1de13123d2b232bb3575effd5f31f0e12905643d45c`. No figure is published for
  0.1.4, so a record it writes carries `null` for `precision` and `differsAccuracy`, shown as
  "unmeasured". The checker that runs it is 0.1.4. The comparison (0.2.0), the schemas, the record
  members and sections 1 to 17 are unchanged.

- **2026-10-06.** Spec 0.1.2 (section 17). A `reference_closes` advisory is compared by the 7.4
  `closes` check, so on an open pull request whose closing references do not list an existing
  issue its note is now `unanswered:closing_link_unsettled`, not `differs:not_closing`. The
  advisory note pattern of `record-0.2-draft.schema.json` accepts the reason. The comparison stays
  0.2.0: its own rules are unchanged, the gate check under it is named by the record's `spec` and
  `checker`, and the published `differs` figure was measured on merged pull requests only, whose
  notes do not change. The extractor and the record members are unchanged.

- **2026-10-06.** Advisory extractor 0.1.3: a file list after a colon binds to the verb of the
  clause before it ("Files changed: …"), and a timestamp after "Merged at:" or "Merge time:" binds
  as `merged_at` (D.11.3, item 7); a pull request's own closing keyword or commit is proposed
  beside another issue that is not the verb's subject, and `implemented` binds a SHA after
  "commit"; a closing keyword in a parenthetical history is not read; "by design" narrates a
  failure, and an edit staged to cause one proposes no file claim (D.11.3, item 6;
  `docs/advisory.md`, "Lists, merge times and own references"). Context in a neighbouring clause
  and a bare repository name are left as they were. The grammar digest changes from
  `dfd6563a934667a80448e49b7133ade6d2473e5e13cd9d05fd52c761a1a1780b` to
  `2f9a1ed7f03e1ff68c8f719fcafc10c39b580abb1a9e9bdb268f9f5b38a14c37`. The published figures stay
  bound to 0.1.1, so a record written by 0.1.3 carries `null` for `precision` and
  `differsAccuracy`, shown as "unmeasured", until 0.1.3 is measured. The comparison (0.2.0), the
  schemas, the record members and sections 1 to 17 are unchanged.

- **2026-10-05.** Advisory extractor 0.1.2: a claim is proposed only as this pull request's
  (D.11.3, item 6). The extractor's rules and their tests are in `src/advisory/`. The grammar
  digest changes from `ab77ce47d1c5172ec912d1221e03bbe5b312ff5dc2acb594c4b8549fe602c360` to
  `dfd6563a934667a80448e49b7133ade6d2473e5e13cd9d05fd52c761a1a1780b`. The published figures stay
  bound to 0.1.1 and are not rebound, so a record written by 0.1.2 carries `null` for
  `precision` and `differsAccuracy`, shown as "unmeasured", until 0.1.2 is measured. The
  comparison (0.2.0), the schemas, the record members and sections 1 to 17 are unchanged.

- **2026-10-05.** Measured figures, published: the advisory section gains `differsAccuracy`, with
  its `baseRate`, and a figure gains `interval`, `pullRequests` and
  `method` (D.11.2). The published figures are extraction precision 0.80 (24 of 30) for extractor
  0.1.1, and 0 of 20 `differs` advisories marking a false claim, beside a base rate of 0 of 44 checkable advisories,
  for extractor 0.1.1 and comparison 0.2.0. Each is carried only for the exact extractor digest,
  and comparison version, it was measured on. Only the advisory section's figure fields and
  `digests.advisory` change. Every other record member, the notes, the extractor, the comparison,
  and the 0.1 schemas and records are unchanged.
- **2026-10-05.** Presentation of `differs`: a preregistered decision rule on the accuracy of
  `differs` notes fired, so every surface a person reads shows a `differs` note as
  "possible disagreement, unverified", with one fixed line beside the advisories (D.11.4). The
  presentation changes and the values do not: the note stays `differs:<reason>`, the schemas and
  the comparison (0.2.0) are unchanged, and every existing record verifies as before.
- **2026-10-05.** Advisory comparison 0.2.0: a `file_changed` advisory whose value is a bare name
  or a partial path is matched against the changed paths by name, giving the
  new notes `agrees_by_name` or `unanswered:ambiguous_path`, where comparison 0.1.0 gave
  `differs:declared_not_changed` for a file the pull request had changed at a full path (D.11.4).
  The advisory section gains `comparison` (D.11.2). The extractor (0.1.1) and its digest are
  unchanged. The gate's 7.3 check, D.6 and sections 1 to 17 are unchanged.
- **2026-10-05.** Advisory extractor 0.1.1: a path inside a bracket still open at the path, or
  after an analogue phrase, no longer binds to a verb outside the bracket or before the phrase
  (D.11.3, item 4; `docs/advisory.md`, "Asides and analogues"). The grammar digest changes, so no
  precision measured on 0.1.0 applies to 0.1.1. Sections 1 to 17 are unchanged.

### D.13 A baseline: test counts at the base commit

This subsection is DRAFT, as is everything under DRAFT 0.2.0. It adds no claim row and changes no
verdict.

**Why.** A `tests` claim is checked at the head (section 7.5). "34 passed" can be true at the head
after three tests were skipped or deleted, and the head's record alone cannot show that. The base
commit's record, where CI ran there, can: it is the same workflow's record before the change. It is
read, never run.

**When.** Only when the checker is asked to (`dunstan check --base-tests`; the Action's
`base-tests: true`), and only for a block that declares at least one `junit` test record. A record
that holds a baseline is a DRAFT record (D.2). Without one, nothing here is read or written.

**What is read.** The pull request's `base.sha`, from the read of the pull request section 6
already makes (no further request). For each distinct `junit` record the block declares, in the
order `testRecords` uses, the candidate runs at `base.sha`, by section 7.5's rule for the head:
the runs of that workflow file whose head SHA is `base.sha`, each at its latest attempt, with the
named job, and the one artifact of the name that job's latest attempt uploaded. Each test case
counts once: as `skipped` if it has a `skipped` child, otherwise as `executed`, and an executed one
as `failed` as in section 7.5. The head's candidate runs are counted the same way, from the reads section 7.5
already makes: the head is not read twice. No test case name is read or recorded.

**The evidence.** `evidence.baseline` is `{baseSha, testRecords}`. `baseSha` is the `base.sha` the
pull request read gave, or `null` where it gave none. Each `testRecords` entry is
`{record, head, base}`; `head` and `base` each hold `{status: "ok", runs}`, every run
`{runId, runAttempt, executed, skipped, failed}` in ascending `runId`, or a read status as in
section 6. A `base.sha` that is `null` makes `base` `unpopulated` with field `base.sha`. The 0.1
`testRecords` section is the head's runs; since spec 0.1.14 it holds each run's `skipped` too, and
the count row reads it (section 7.5). A baseline is context still: no row reads `baseline`.
`digests.evidence` covers `baseline`.

**What it shows.** A side settles counts when its candidate runs agree, as section 7.5 requires of
a count; otherwise it settles none, for the reason a count row would take (`record_not_found`,
`record_ambiguous`, or the side's read status). Where both sides settle, the reference checker
prints the two sets of counts beside the verdict as context (section 8.3), and states when skipped
test cases rose or executed test cases fell from base to head. Nothing it prints is in the record,
and nothing it compares is a claim: a rise in skipped tests may be deliberate. A gate that wants to
act on it reads the counts from the record.

**What it does not show.** The base commit is the one GitHub gives as the pull request's base, not
the merge base, and it can change while the pull request is open; the record holds which one was
read.
Counts do not show which test was skipped or added, and a base commit on which CI did not run, or
whose artifact has expired, settles nothing. A workflow the pull request changed (section 8.3) can
make the head's counts its own, as section 7.5 says of the record it produced.

**Re-running.** Offline verify recomputes the digests over the recorded baseline, as over any
evidence. As in D.8, an online re-run of a draft record is not defined.

**What a record would newly publish.** Beyond section 14: the pull request's base commit, and the
run ids, attempts and counts of the base's candidate runs.

### D.14 Test paths: what the consumer counts as a test file

This subsection is DRAFT, as is everything under DRAFT 0.2.0. It adds no claim row and changes no
verdict.

**Why.** A pull request that edits its tests can make "34 passed" true by changing what is tested.
Which changed files are tests is not in the record, and a checker does not guess (section 14). The
consumer knows, and can say so.

**Given, never read.** The consumer gives the checker a list of patterns: `dunstan check
--test-paths <pattern>`, once per pattern; the Action's `test-paths` input, one per line (blank
lines and lines starting with `#` left out); or the MCP tool's `testPaths`. The checker never reads
them from the repository, whose files' contents it does not read (section 2), and a pull request
cannot change them without changing the workflow that gives them, which section 8.3 prints as
context. At most 50 patterns, each at most 200 characters, none empty, starting with `/` or `!`,
with a `.` or `..` segment, or with `\`, `[`, `]` or nested or unbalanced `{ }`; each is kept once.
GitHub only in this draft.

**Matching.** A pattern without `/` matches a changed file's last path segment, in any directory
(`*_test.go`); one with `/` matches the whole path from the root (`src/**/*.test.ts`). `**` as a
whole segment matches any number of segments, none included; `*` any characters but `/`; `?` one
character but `/`; `{a,b}` either alternative. Nothing else is special. An entry of `files.entries`
is a test file when a pattern matches its `path` or its `previousPath`.

**The evidence.** `evidence.testPaths` is `{patterns}`, the patterns as given, written only when a
block is found. A record that holds it is a DRAFT record (D.2), and `digests.evidence` covers it.

**What it shows.** The reference checker prints each test file the pull request changes beside the
verdict as context (section 8.3), with its status and, for a rename, its previous path. Where the
file list is incomplete it also says that more test files may be unlisted, and where the list is
unreadable or absent, that test file changes are unknown, with the reason the scope rows give.
Nothing it prints is in the record, and nothing is a claim: changing a test is often the work.

**Proposing patterns.** Someone has to write the patterns, and a model may help, as `suggest`
does: it proposes, and a person accepts. `dunstan init` prints the defaults of the test runners it
finds (pytest's `python_files`, Jest's `testMatch`, Vitest's `include`, Go's `_test.go` files and
`testdata`, Maven's and Gradle's `src/test`) for the Action's `test-paths` input. The MCP tool's
`testPaths` asks the calling model to pass only patterns the user accepted. A model the checker
calls itself runs on the user's own machine, never a hosted one, and only proposes: what it says
never enters a record. `dunstan-eval propose-test-paths` is that proposer: it sends a model behind
an Ollama-compatible API on a loopback address (any other endpoint is refused) the checkout's
tracked file paths, at most 3,000 and never their contents, with temperature 0, and prints each
pattern it answers that is a test path, with how many paths it matches and the model's name and
digest; a pattern that is not one is listed as left out. It also lists the largest top-level
directories (at most ten) in which no accepted pattern matches a path, so the person reviewing it
sees a directory of tests or fixtures the model missed.

**Re-running.** Offline verify recomputes the digests over the recorded patterns, as over any
evidence; the context is worked out again from the record. As in D.8, an online re-run of a draft
record is not defined.

### D.15 Scanner findings: a declared count checked against the SARIF file CI published

This subsection is DRAFT, as is everything under DRAFT 0.2.0. It adds a block member and claim
rows, in a DRAFT block and a DRAFT record only. No 0.1 block, row, reason, verdict or record
changes.

**Why.** Agents write security claims in their reports: "pinned every action", "fixed the zizmor
findings". A 0.1 block cannot declare them, so a checker cannot check them. Scanners that can
answer them, zizmor and OSV-Scanner among them, already run in many CI pipelines and write SARIF
2.1.0, which a workflow can upload as an artifact. A checker reads that file as it reads a JUnit
record (section 7.5). It never runs a scanner, never reads a repository file, and reports nothing
about a scanner the block makes no claim about: it checks claims, it is not another scanner.

**When.** Only when the checker is asked to read DRAFT blocks (`dunstan check --draft-scans`), and
only for a block that is one. Without that, a DRAFT block is read as any other block is: its
`dunstan` is not `"0.1"`, so it is `block_invalid` (`schema_violation`), as before. A record whose
block is a DRAFT block is a DRAFT record (D.2). GitHub only in this draft: a GitLab reader would
read the named job's artifacts archive in the head pipeline, as G.3 reads a `junit` record, and
this draft leaves it there.

**The block member.** A DRAFT block is a JSON object with `"dunstan": "0.2-draft"`, every member a
0.1 block may have, each as section 4 defines it, and `scans`, which it MUST have; no other member.
It validates against `$defs/handbackBlock` of `spec/schema/record-0.2-draft.schema.json`. The 0.1
block schema is unchanged: a block with `"dunstan": "0.1"` and `scans` is invalid, with or without
DRAFT blocks read. `"0.2-draft"` is not of the form `major.minor`, so section 5 step 3 does not
refuse it as `unsupported_version`.

`scans` is `[{tool, findings, record}]`, at least one item, each with exactly these members.

- `tool` is the scanner, a string of 1 to 256 characters, compared exactly, case sensitive, with
  the `tool.driver.name` of each SARIF run in the file (`zizmor`, `osv-scanner`).
- `findings` is a non-negative integer: the number of findings the agent says the scanner reports
  at the head.
- `record` is `{"kind": "sarif", "workflow", "job", "artifact", "path"}`, each member read as a
  `junit` record's is (section 4), `path` naming the SARIF file inside the artifact; or
  `{"kind": "local"}`, exactly that member. A record of any other kind is legal, with any other
  members.

**What is read.** For each distinct `sarif` record, in order of first appearance, the candidate
runs at `headCommit`, by section 7.5's rule for a `junit` record with a SARIF file in place of a
JUnit file: the runs of that workflow file whose head SHA is `headCommit`, each at its latest
attempt, with a job named `job` whose latest attempt uploaded the one artifact named `artifact`
holding a file at `path`. The reads, and every outcome of them (an expired artifact, one outside
the job's latest attempt, two within it, a download that fails), are section 7.5's. Nothing is
read for a `local` record or a record of another kind.

A file is a SARIF file a checker counts only if it is at most 8,388,608 bytes, valid UTF-8, JSON
nested no deeper than 64 with no object holding two members of one name, and a JSON object whose
`version` is `"2.1.0"` and whose `runs` is an array of at most 100 runs. Each run MUST be an object
whose `tool.driver.name` is a string, whose `tool.driver.version`, if present, is a string, and
whose `results` is an array; SARIF reads an absent or null `results` as results not computed, which
is no count. The file holds at most 100,000 results in all, each an object. A result's `level`, if
present, is one of `error`, `warning`, `note` and `none`; its `ruleId`, if present, is a string;
its `suppressions`, if present and not null, is an array of objects, each `status`, if present,
one of `accepted`, `underReview` and `rejected`. Each string a checker records (a driver's name
and version, a rule id) is 1 to 256 characters with no control character and no lone surrogate,
and a run has at most 1,000 distinct rule ids. A file that is not so is unparseable: the artifact
read is `unreadable`, with the read's `error` `parse`, as for a JUnit file that is not
well-formed.

**Metadata, not source** (section 2). A SARIF result's message, locations, region, snippet,
fingerprints and property bags, and a rule's descriptions, can quote the repository's files. From
each run a checker reads only `tool.driver.name` and `tool.driver.version`; from each result only
`ruleId`, `level` and `suppressions[].status`. It MUST NOT record or digest anything else from the
file, except the `sources` entry's SHA-256 of the artifact as read, which section 6 requires of
every read.

**What counts as a finding** (the operator's ruling). Every result that has no suppression whose
status is `accepted`. A suppression with no `status` is read as `accepted`, as SARIF 2.1.0
defaults it (the clause is an open question below). An absent, null or empty `suppressions` is no
suppression. The level does not filter: every level counts, and the counts per level are recorded
beside the total. A result with no `level` is counted as `warning`, the level as written with
SARIF's last default; a checker does not read the result's `kind` or its rule's configuration, so
the per-level counts are context and decide nothing.

**The evidence.** `evidence.scanRecords`: per distinct `sarif` record, in order of first
appearance, `{record, status: "ok", runs}` or `{record}` with a read status as in section 6. Each
run is `{runId, runAttempt, tools}`, in ascending `runId`, and `tools` holds one entry per SARIF run
in the file, in file order: `{name, version, findings, byLevel: {error, warning, note, none},
ruleIds: [{ruleId, count}]}`, `version` `null` where the driver gives none, and `ruleIds` the
counted results per rule id, in code-unit order, a result with no `ruleId` counted under `null`,
first. `digests.evidence` covers `scanRecords`.

**The rows.** One per `scans[i]`, `count:/scans/<i>/findings`, check `count`, after every 0.1
count row (after `checks.noneFailed`) and before `mergedAt` in the section 7.1 order. Each is
decided in this order, from the recorded evidence only:

1. A `local` record: `unverifiable`, `local_run_not_in_record`. Any other kind but `sarif`:
   `unverifiable`, `no_comparable_record_field`.
2. Section 7.5's rule for a record the pull request produced: if the record's `workflow` is the
   `path` or `previousPath` of a changed-file entry, `unverifiable`,
   `record_producer_changed_by_pr`; otherwise, where `files` cannot show the workflow unchanged,
   the reason the scope rows give.
3. The record's `scanRecords` entry absent: `unverifiable`,
   `evidence_field_unpopulated:scanRecords`; not `ok`: `unverifiable` with its read status's reason
   (`source_unreadable:artifact` for an unparseable file).
4. No candidate run: `unverifiable`, `record_not_found`.
5. Each candidate run answers with the sum of `findings` over its `tools` entries whose `name` is
   `tool`, or with none where no entry is. Runs whose answers differ, one with none among them, are
   `unverifiable`, `record_ambiguous`: a checker MUST NOT pick one.
6. The tool (the operator's ruling): where no candidate run's file holds a run of `tool`,
   `unverifiable`, `scan_tool_not_in_record`. The record does not answer a claim about that tool,
   and no count is read as zero for it.
7. The count: `pass` if `findings` equals the answer, which is `observed`; otherwise `fail`,
   `count_mismatch`.

The claim is the head's count only (the operator's ruling). Whether the change added findings,
against the base commit, is not compared.

| Reason | Verdict | Meaning |
| --- | --- | --- |
| `scan_tool_not_in_record` | unverifiable | No SARIF run in the named file has `tool.driver.name` equal to the declared `tool`. |

Every other reason a scan row gives is a section 16 reason, with its section 16 verdict.

**The verdict.** A scan row is in `claims` and in `digests.claims`, and it does not enter
`predicate.verdict`: the record's verdict stays the section 8 function of the other rows. A DRAFT
record with a failing scan row and passing 0.1 rows is `pass`. Whether a 0.2 verdict would include
scan rows is the operator's to decide (open question 1). Until then a gate that wants to act on a
scan row reads it from the record, which holds it.

**What it shows.** That the head's SARIF file, as CI published it, holds the declared number of
unsuppressed findings for the named tool; or that it holds another number, or cannot say. The
reference checker prints, under each scan row, the tool, the declared count and what the record
holds, with its levels and up to ten rule ids, or the tools the file does hold, and a line on what
would settle it. Nothing it prints names a file path or quotes a message from the SARIF file: the
record holds neither.

**What it does not show.** That the scan was the right one: a scanner's configuration, its rule
set and what it was run over are the workflow's, and a pull request that changes the workflow
file is caught (step 2), but one that changes what the workflow runs is not (section 14). A count
does not show which findings they are, or that a finding the agent fixed is not replaced by
another; a matching count is not a clean scan unless the declared count is 0. A scanner that did
not run, an expired artifact, or a scan run only on the agent's machine settles nothing: each is
`unverifiable`, never a clean scan.

**Re-running.** Offline verify recomputes each scan row and the verdict from `block.value` and the
recorded `scanRecords`, and the digests over them, as for any row. As in D.8, an online re-run of a
draft record is not defined.

**What a record would newly publish.** Beyond section 14: the scanners' names and versions, the
number of unsuppressed findings per SARIF run and per level, and their rule ids, which name a kind
of finding (`unpinned-uses`) or, for a dependency scanner, an advisory (`GHSA-…`), never a file,
line or message.

**Open questions for the operator.**

1. **The verdict.** Should a 0.2 verdict include scan rows, as section 8 includes the count rows?
   This draft leaves them out, so a record's verdict reads as before whatever a DRAFT block
   declares. Including them would make a false finding count fail a record.
2. **A suppression with no status.** The rule above reads it as `accepted`, which is the default
   this draft takes SARIF 2.1.0's suppression object to give its `status` property. The SARIF
   2.1.0 text could not be read where this draft was written, so the clause and its section number
   are to be quoted here, from the OASIS standard, before the rule is adopted; if SARIF gives no
   default, such a result should be counted, or its row made `unverifiable`.
3. **A result with no level.** It is counted as `warning`, without the result's `kind` or its
   rule's `defaultConfiguration`. The per-level counts are context; should a checker read the rule
   configuration to place them exactly, or record such a result under a level of its own?

### D.16 Commit trailers: declared links and authorship, as context

This subsection is DRAFT, as is everything under DRAFT 0.2.0. It adds no claim row and changes no
verdict.

**Why.** A commit can say which session made it and who helped: GitHub Copilot's coding agent
writes an `Agent-Logs-Url` trailer, a link to the session's logs, on its commits, and agents and
people write `Co-Authored-By` and `Assisted-by`. A reviewer reading a record would like to see these
beside the verdict. They are what the commit declares of itself, never evidence that a claim holds:
a link to a session's logs says where a log is, not what happened in it.

**Given.** Only when the consumer asks: `dunstan check --trailers`. Without it nothing here is read,
recorded or printed. GitHub only in this draft, and the CLI only: no Action input, MCP tool option or
hosted read.

**What is read.** For each commit of the pull request, the same commits the close rows read (section
7.4) under the same rule, the commit message's body: one fixed GraphQL query asks for each commit's
`oid` and `messageBody`, the message after its first line, and never for `message` or
`messageHeadline`. GitHub lists at most 250 commits of a pull request; a list shorter than the
count GitHub gives is unreadable. The first line is never read: git never takes it for a trailer.

**The trailer block.** Found by git's own rules (`git-interpret-trailers(1)`, DESCRIPTION), read as
`git interpret-trailers --parse --no-divider` reads a message with no configuration: the last
paragraph of the body (the body is preceded by the blank line that ends the first line's
paragraph), ignoring trailing blank lines and lines that start with `#`, when that paragraph is all
trailers, or holds a Git-generated trailer (`Signed-off-by: `, `(cherry picked from commit `) and
is at least 25% trailers. A trailer line is a key of ASCII letters, digits and `-`, then any spaces
or tabs, then `:`; a line that starts with whitespace continues the trailer before it, and a value
over several lines is unfolded to one, each line break and the whitespace after it becoming one
space. A `---` line ends nothing: a commit message is not a patch.

**What is kept.** Three keys only, matched without regard to case and recorded under these names:
`Agent-Logs-Url`, `Co-Authored-By`, `Assisted-by`. Each value as written, unfolded and trimmed; a
trailer with an empty value is not kept. At most 20 per commit, in message order, each value at most
500 characters (Unicode code points), with the number of trailers and characters left out. An
`Agent-Logs-Url` whose value is not an absolute `https` URL, or was cut, is kept with the note
`not a link`. Nothing else of the message is kept.

**Never.** A checker never fetches, follows or resolves a trailer's value, and never reads the logs
a link names. No trailer is a claim, a pass, a fail or evidence for any row.

**The evidence.** `evidence.trailers` is `{status: "ok", commits}`: one entry
`{commit, trailers, leftOut}` per commit with at least one kept trailer, in the order GitHub lists
the commits, each once; `trailers` are `{key, value, note?}` in message order, and `leftOut` is
`{trailers, characters}`. A read that fails, answers with an error or in another shape is
`{status: "unreadable", source: "pull_request_commits", reason: "read_failed"}`, and a list short
of GitHub's count has `reason` `commits_short_of_total`. Written only with `--trailers` and only
when a block is found. A record that holds it is a DRAFT record (D.2), and `digests.evidence`
covers it.

**What it shows.** The reference checker prints, after the verdict and as context (section 8.3),
one line per distinct value, the head commit's first and then the other commits' from the newest:
`Agent-Logs-Url, declared by commit <sha12> (a link the commit declares; not fetched; not evidence):
<url>` (with `not a link` in place of the first clause for a noted value), and
`declared authorship, commit <sha12>: Co-Authored-By: <value>`, and the same for `Assisted-by`. A
value several commits carry is printed once, with every commit. It prints what the limits left out,
that no commit declares any of the three, or that the read is unreadable, with its reason. Control
characters in a value are printed escaped. Nothing it prints is a claim.

**What it does not show.** That the session the link names made the commit, or that the named
people helped: anyone who writes a commit message can write a trailer. A trailer is a declaration
by the commit, beside the record, never part of it.

**Re-running.** Offline verify recomputes the digests over the recorded trailers, as over any
evidence; the context is worked out again from the record. As in D.8, an online re-run of a draft
record is not defined.

**What a record would newly publish.** Beyond section 14: the values of the trailers kept, which can
include the names and email addresses a `Co-Authored-By` or `Assisted-by` trailer gives, and the link
an `Agent-Logs-Url` gives. Never a commit message.

### D.17 Observed claims from session logs

This subsection is DRAFT, as is everything under DRAFT 0.2.0. It adds no claim row, and changes a
verdict only as D.17.9 gives: a report with session logs and no block.

#### D.17.1 Scope

A **session log** is a timeline of a coding agent's harness hook events: a JSON object whose
`timeline` is an array of events, each with an `eventId`, an `event` name (`preToolUse`,
`postToolUse`, `beforeSubmitPrompt`, `afterAgentResponse`, `sessionEnd`, …) and a `ts`, beside a
top-level `sessionId`, `parentSessionId`, `affectedEntities` (for example
`[{"gitCommit": "<id>"}]`) and `provider` (harness, agent and models). A tool event carries the
producer's own field names: `tool_name`, `tool_use_id`, `tool_input` (for a shell tool,
`tool_input.command`) and, for a file tool, `path_hashes`, an object from an absolute path to a hash
or `null`.

A checker reads such a log only when asked: `dunstan check --session-log <file>`, given once per
file, one file per session. What it finds there are **observed claims**: what the session's tools
wrote, ran and committed, each checked against the record. They are information for whoever reads
the record:

- Observed claims MUST NOT enter `predicate.verdict` or `predicate.claims`, except as D.17.9
  gives: a report with no block and a log a supported adapter read gets its verdict from the logs.
  A block's verdict is the same with or without them.
- No observed claim is `fail` except `commit_produced` with `commit_not_in_pull_request` (D.17.9).

GitHub only in this draft. The CLI reads each log from a file; a hosted check takes each log posted
inline with its SHA-256 and never fetches one (D.17.7, item 4). No Action input or MCP tool option.
A harness transcript is not a session log: the reference checker refuses one and names the command
that converts it on the agent's machine (D.17.10).

#### D.17.2 Extraction

The extractor reads the log's `timeline` array, never a member named `events`. It MUST be
deterministic and MUST NOT use a model, the network or a clock. It reads tool events only: a prompt,
a response, a tool's output and every other text propose nothing, and each event is counted by its
name only.

- **Adapters.** The log's `provider.harness.name` selects an adapter of the rules, which names the
  harness's write tools, shell tools and the `tool_input` fields that hold a path. A harness with no
  adapter gives no event and no commit; its tool events are counted as unsupported. That is never
  an error and never a pass.
- **A write.** A write tool's `postToolUse` is a completed write. Its paths are the `path_hashes`
  keys, or else the first of the adapter's path fields in `tool_input`, each once, in the order
  given. A write tool's `preToolUse` with no `postToolUse` of the same `tool_use_id` is a write that
  did not complete.
- **A shell command.** A shell tool's `preToolUse` with a string `tool_input.command` is a command.
  Its class is `test`, `build` or `lint`, by the first matching pattern of the rules, each anchored
  at the start of the command, or `unclassified`. It is completed when a `postToolUse` of the same
  `tool_use_id` exists. Nothing is read from its output.
- **A commit.** Each `affectedEntities[].gitCommit`.

The rules are `src/sessionlog/rules.json` and are named by `{version, sha256}`, the SHA-256 over the
JCS bytes of the rules data (section 10), as D.11.3 names the advisory grammar: any change to a
tool list or a pattern changes it. For `session-log-rules-0.1.0`, the rules as this draft gives
them:

```
e5f7c58b2e22b164b7fd410d17060b2c37d96c9f13019900fadafd50165e6ea7
```

**The repository root.** Paths in a log are absolute paths on the agent's machine. The consumer
gives the repository's root there with `--session-log-root <abs path>`. A path is mapped to a
repository path only when it lies under the root and the rest holds no empty, `.` or `..` segment
and no NUL; any other path is unmapped. Without `--session-log-root` every path is unmapped. The
checker never guesses a root. A log in the trimmed form of D.17.10 is the one exception: its paths
are already relative to the root, and are read as D.17.10 gives.

A log that is not JSON, is not a JSON object, has no `timeline` array or has no `sessionId` string
is refused: the command exits with a usage error naming the file, and no record is written.

#### D.17.3 The record

**`evidence.sessionLogs`**: one entry per file given, in the order given:

```json
{ "sessionId": "0c1d2e3f-4a5b-4c6d-8e7f-90a1b2c3d4e5", "parentSessionId": null,
  "sha256": "<64 hex>",
  "provider": { "harness": "cursor", "agent": "example-agent", "models": ["example-model"] },
  "adapter": { "name": "cursor", "version": "0.1.0" },
  "rules": { "version": "session-log-rules-0.1.0", "sha256": "<64 hex>" },
  "events": [
    { "eventId": "e3", "event": "postToolUse", "toolName": "Write", "toolUseId": "t1",
      "paths": [ { "repoPath": "src/a.ts", "hashGiven": true } ], "completed": true },
    { "eventId": "c1", "event": "preToolUse", "toolName": "Shell", "toolUseId": "s1",
      "class": "test", "pattern": "test.package-manager", "completed": true } ],
  "commits": [ "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" ],
  "counts": { "events": { "postToolUse": 2, "preToolUse": 2, "sessionEnd": 1 },
              "unmappedPaths": 0, "unclassifiedCommands": 0, "unsupportedEvents": 0,
              "notCompletedWrites": 0 } }
```

- `sha256` is over the log file's bytes as read.
- `provider` holds the harness, agent and model names, as the log gives them.
- `adapter` is the adapter that read the log, or `null` for a harness with none.
- `events` holds only the tool events a rule read: a completed write's `postToolUse` (or a write's
  lone `preToolUse`) with its `paths`, and a command's `preToolUse` with its `class` and, for a
  classified command, the id of the `pattern` that matched it. `repoPath` is `null` for an unmapped
  path.
- `commits` holds each `gitCommit`: 40 or 64 lowercase hex as given, and `null` for any other form.
- `counts` gives every event by name, and the counts of unmapped paths, unclassified commands,
  tool events of a harness with no adapter (`unsupportedEvents`) and writes that did not complete.

What `sessionLogs` never holds:

- a prompt, a response or any other text of the log;
- a command string. A shell event records only its class and the pattern id, because a command line
  can carry a token;
- an absolute path. An unmapped path is counted, and recorded as `null`;
- a hash value. `hashGiven` only, by section 2.

**`evidence.pullRequestCommits`**: the pull request's commits, read as the close rows read them
(section 7.4: GitHub lists at most 250, and a list shorter than the count it gives is unreadable),
written only when a log names a 40-hex commit that is not the head. Its value is the
`closeEvents.pullRequest` member's shape.

**`predicate.observedClaims`**: `{id, kind, sessionId, eventId, value, verdict, reason?}`, in log
order and then timeline order, each log's commits after its events, with `digests.observedClaims`,
the SHA-256 over the JCS bytes of the array. `digests.observedClaims` is REQUIRED when
`observedClaims` is present. `id` is the kind and a JSON Pointer into `evidence`:
`file_written:/sessionLogs/<i>/events/<j>/paths/<k>`, `command_run:/sessionLogs/<i>/events/<j>` or
`commit_produced:/sessionLogs/<i>/commits/<k>`. `value` is the repository path (`null` when
unmapped), the command's class, or the commit as recorded. As in section 7.1, a `pass` carries no
`reason`, and an `unverifiable` always does.

**Subject.** After the 0.1 subject entries (section 9.1), one per log, in the order given:
`{"name": "session-log:<sessionId>", "digest": {"sha256": "<sha256>"}}`.

**Type.** A record with any of these is a DRAFT record (D.2), and `digests.evidence` covers
`sessionLogs` and `pullRequestCommits`.

#### D.17.4 Kinds and checks

The verdict is `pass` or `unverifiable`, with one `fail`: a 40-hex commit the log says the session
produced that the pull request's commit list, read in full, lacks (D.17.9). A log is a statement
about the session, not about the pull request, so a path the pull request does not hold does not
contradict it: a file written and then deleted, or written outside the change, is ordinary, and so
is a pull request file a shell command wrote, which no write tool shows. A commit is not like a
path: a commit the session produced and the pull request does not hold is not the work the pull
request carries. Where the log and the block differ is D.17.8's to say, as context and never as a
verdict. Each claim is decided in this order, from the recorded evidence only:

| `kind` | `value` | `pass` when | Otherwise |
| --- | --- | --- | --- |
| `commit_produced` | a commit | it is 40 hex and is `pullRequest.headSha`, or is in `pullRequestCommits` | 64 hex or another form: `commit_format_differs`. Not the head, and `pullRequestCommits` unread: its read status's reason (`source_unreadable:pull_request_commits`), or `evidence_field_unpopulated:pullRequestCommits` where it is absent. Read, and so read in full (section 7.4), and not in it: `fail`, `commit_not_in_pull_request` (D.17.9) |
| `file_written` | a repository path | the write completed and the path is a `files.entries` entry's `path` or `previousPath` | in this order: `write_not_completed`; `path_unmapped`; the file list's read status (`evidence_field_unpopulated:files` where there is none, as in a record from before D.17.10 with no block); `file_list_truncated` where the list is incomplete; `path_not_in_pull_request` |
| `command_run` | the command's class | never | `command_local_only` for a classified command, `command_unclassified` otherwise. A command run on the agent's machine has no counterpart in the record; CI's check runs are section 7.5's |

New reasons, DRAFT (section 16): `commit_not_in_pull_request`, `commit_format_differs`,
`path_not_in_pull_request`, `write_not_completed`, `path_unmapped`, `command_local_only` and
`command_unclassified`. An observed claim also gives the section 16 reasons `file_list_truncated`,
`source_unreadable:<kind>` and `evidence_field_unpopulated:<field>`.

**What it shows.** The reference checker prints, after the verdict and as context (section 8.3), one
line per session: `session <sessionId first 8> (<harness>): <n> observed claims; <p> in the pull
request, <u> unverifiable (<reason>: <count>, ...)`, the reasons in code-unit order. Where `<f>`
claims of the session fail, `<f> not in the pull request (commit_not_in_pull_request), ` comes
before `<u> unverifiable`; a session with no fail prints the line as before. It is never part of
the title, the conclusion or the exit status, which D.17.9 decides for a report with no block.

#### D.17.5 Re-running

**Offline verify** recomputes `observedClaims` from the recorded `events` and `commits` and the
recorded evidence, checks that each log was read by the rules the checker runs, and compares the
claims and `digests.observedClaims` byte for byte; a difference names the member
(`/predicate/observedClaims/<i>`). It does not re-read the log, which the record does not hold. The
subject entries are recomputed as section 12 recomputes the others.

**The online re-run** re-reads the sources, and needs the same log files, in the same order. The
record's `rerun.online` names each `--session-log` file, by its path as given when that is relative
and by its base name when it is absolute, and `--session-log-root <root>` without its value when a
root was given: the record holds no absolute path. A hosted check names each log by the last path
segment of the uri it was posted with, or `session-log-<n>.json` (1-based) when that segment cannot
name a file or would collide with another log's name, case ignored. If a log's bytes differ from
the recorded `sha256`, the re-run refuses and names the session. This is the one DRAFT record an
online re-run is defined for here; a record with reader claims or advisories is still not re-run
(D.8).

#### D.17.6 What a record newly publishes

Beyond section 14: session ids and their parents; harness, agent and model names; tool names and
event ids; the repository paths the session's tools wrote; command classes and pattern ids; the
commits a log names; and the pull request's commit ids. Never a prompt, a response, a command
string, an absolute path or a hash.

#### D.17.7 Rulings

1. **Ruled (operator, 2026-12-18).** An observed claim is `pass` or `unverifiable`, never `fail`.
   A log is the harness's own account of a session. A path written and not in the pull request (a
   file written and then deleted) and a pull-request file no write tool wrote (a file a shell
   command produced, such as a build output) are ordinary, so neither is a contradiction.
   **Ruled (operator, 2026-12-19), amending it:** a `commit_produced` claim whose 40-hex commit the
   pull request's commit list, read in full, lacks is `fail`, `commit_not_in_pull_request` (D.17.9).
   A commit the session says it produced and the pull request does not hold is not a file that came
   and went: it is work the pull request does not carry.
2. **Ruled (operator, 2026-12-17).** Observed claims do not enter the verdict, `predicate.claims` or
   `digests.claims`. The operator will revisit this with the session-log numbers.
   **Ruled (operator, 2026-12-19), narrowing it to a record with a block:** with no block, the
   verdict comes from the logs (D.17.9). A block and a log are both the agent's own claims, checked
   against the repository, so a report with logs and no block has claims to check.
3. **Ruled (operator, 2026-12-18).** The spec describes the log format by its shape only and does
   not name its origin.
4. **Ruled (operator, 2026-12-19).** A session log reaches a hosted check inline: the caller posts
   each log's bytes with their SHA-256 and a uri. The checker refuses a log whose bytes do not match
   its digest, before it reads anything else, and fetches nothing, so its network stays the GitHub
   routes it already reads. The uri names the log and is never fetched. Fetching a log by its uri,
   for example from a GitHub Actions artifact of the same repository, was rejected.

#### D.17.8 Comparing a block with session logs

This subsection is DRAFT. It adds no claim row, no reason and no verdict.

**Why.** Where a report has a block and the pull request has session logs, the two can be compared:
the block says what the change is, and the logs say what the session's tools did. Neither alone can
show where they differ. A missing event is not proof that something did not happen: a file can
change through a shell command, and a log can be partial. So the comparison is context under section
8.3, never a claim row and never a verdict.

**When.** Only with `--session-log`, and only when the block is `found` and at least one log has a
supported adapter (D.17.2). Otherwise the member is absent: a report with no block, and logs whose
harnesses have no adapter, give no comparison at all.

**What is compared.** Only the recorded block, `evidence.files` and `evidence.sessionLogs`. A
comparison never reads a file's content, a prompt or a command string: it reads the mapped
repository paths of completed writes, command classes and commits as `sessionLogs` holds them. A
**written path** is the `repoPath` of a completed write event (a write that did not complete, and an
unmapped path, are not written paths). Two paths **name the same file** when they are equal, or are
the `path` and `previousPath` of one `files.entries` entry: either path of a rename.

**A file list not read in full.** When `evidence.files` is absent, unreadable or unpopulated, or its
`complete` is `false`, the comparison says so with a `files_not_read` entry whose value is the reason
D.17.4 gives an observed write for the same evidence: `evidence_field_unpopulated:files`,
`source_unreadable:<source>`, `evidence_field_unpopulated:<field>` or `file_list_truncated`. No
`written_not_declared` is written then, since a written path missing from a partial list may still be
in the pull request. Renames are matched in the entries that were read, so with no entries a declared
path names only itself. The rest of the comparison is made as without it. A file list read in part
is never treated as the whole list, and a list not read is never treated as an empty one.

| `kind` | `value` | Written when | `sessionIds` |
| --- | --- | --- | --- |
| `declared_not_written` | the declared path | a `filesChanged` path names no file that any written path names | every log an adapter read |
| `written_not_declared` | the written path | the file list was read in full, and a written path is a `files.entries` entry's `path` or `previousPath` and names no file a `filesChanged` path names | the logs that wrote it |
| `files_not_read` | the reason | the file list was not read in full (above) | every log an adapter read |
| `tests_declared_no_test_command` | `null` | the block's `tests` has at least one entry whose `record` is `{"kind": "local"}`, and no log has a command event of class `test` | every log an adapter read |
| `head_not_in_logs` | the block's `headCommit` | at least one log names a 40-hex commit, and none of the logs' 40-hex commits is the block's `headCommit` | every log an adapter read |

A session id appears once in an entry's `sessionIds`, in the order the logs were given. A log of a
harness with no adapter shows nothing, so it is in no entry's `sessionIds` (the operator's ruling,
2026-12-18).

A `tests` entry whose record is in CI (`junit`), or of any other kind but `local`, is checked against
that record (section 7.5), not against the session: a test command the agent did or did not run on its
own machine says nothing about it. So only a declared local run asks for a test command in the logs
(the operator's ruling, 2026-12-18). `head_not_in_logs` is written whenever its condition holds,
including when a commit was pushed after the session the logs record: the declared head is then in no
log, which is what the entry says.

Two things the lane measured on its own transcripts (2026-12-18) are ordinary, and the comparison
shows them as they are. `declared_not_written` names every declared file a shell command wrote
rather than a write tool, such as a bundle a `pnpm build` wrote. A file written and then deleted is a
written path in no pull request, so it gives no `written_not_declared`.

**The member.** `predicate.sourceComparison` is an array of `{kind, value, sessionIds}`, sorted by
`kind` and then by `value` in code-unit order (`null` first), each kind and value once.
`digests.sourceComparison` is the SHA-256 over the JCS bytes of the array (section 10), REQUIRED when
the member is present. It is written after the verdict and never read by it. No entry enters
`predicate.verdict`, `predicate.claims`, `digests.claims` or `observedClaims`, and an empty array
means only that the comparison found no difference, never that the block is right.

**What it shows.** The reference checker prints, after the verdict and after the D.17.4 session
lines, as context (section 8.3), one line per entry, at most 20, then `and <n> more` when there are
more. A `declared_not_written` entry reads `no write tool in the session logs wrote <path> (sessions
<ids>)`, a `files_not_read` entry `the pull request's file list was not read in full (<reason>), so
no written file was compared with it (sessions <ids>)`, and every other `block and session logs
differ: <kind> <value> (sessions <ids>)`, with no value for `tests_declared_no_test_command`. `<ids>` is each session id's first 8 characters,
separated by `, `. It is never part of the title, the conclusion or the exit status.

**Re-running.** Offline verify recomputes `sourceComparison` from the recorded block, `files` and
`sessionLogs`, and compares it and `digests.sourceComparison` byte for byte; a difference names the
member (`/predicate/sourceComparison/<i>`, or `/predicate/sourceComparison` when it is present and
should not be, or absent and should be). The online re-run (D.17.5) recomputes it with the rest.

**What it newly publishes.** Nothing beyond D.17.6: the paths, the head commit and the session ids
it names are already in the record.

#### D.17.9 A pull request with logs and no block

This subsection is DRAFT. By the operator's ruling of 2026-12-19, it supersedes D.17.7 item 2 for a
report with no block, and amends item 1 for one kind of claim.

**Why.** A block and a session log are both the agent's own claims, checked against the
repository. A report with logs and no block still has claims to check: the commits the session says
it produced. Such a report gets a verdict from its logs, and that verdict can fail.

**When.** Only in a DRAFT record written with `--session-log`, where the block is `missing` and at
least one log was read by a supported adapter (D.17.2). A record with a block, ambiguous or invalid
as well as found, a record whose logs all have no adapter, and every 0.1 record are unchanged:
the member below is absent and the verdict is section 8's.

**The rule.** It reads the `commit_produced` and `file_written` claims (D.17.4) of the logs an
adapter read, and the 40-hex commits those logs' `commits` hold, in this order:

1. **`fail`** when any `commit_produced` claim is `fail`: a 40-hex commit a log names is not in the
   pull request, with the commit list read in full (section 7.4: a list shorter than the count
   GitHub gives is unreadable). The reasons are `["commit_not_in_pull_request"]`.
2. **`pass`** when nothing fails, at least one of those claims is `pass`, and the pull request's
   head (`pullRequest.headSha`) is among the logs' 40-hex commits. A head the logs name is itself
   a passing `commit_produced` claim, so the second condition follows from the third. Both are
   stated, as the operator gave them. The reasons are `[]`.
3. **`unverifiable`** otherwise. The reasons are `head_not_in_session_logs` when the head is not
   among the logs' 40-hex commits, and the reason of each `unverifiable` `commit_produced` claim
   (`commit_format_differs`, `source_unreadable:pull_request_commits` or
   `evidence_field_unpopulated:pullRequestCommits`).

It decides nothing else. A `command_run` claim never enters it. A `file_written` claim can count
towards the `pass` of step 2 but never adds a reason, so a write that is `unverifiable` never makes
the verdict `unverifiable` on its own. A written path that is not in the pull request stays context.
The commit claims of a log no adapter read are none (D.17.2).

**The member.** `predicate.sessionLogVerdict` is `{verdict, reasons}`. `verdict` is `pass`, `fail`
or `unverifiable`. `reasons` is an array of reason strings, sorted in code-unit order, each once,
and empty on `pass`. `digests.sessionLogVerdict` is the SHA-256 over the JCS bytes of the member
(section 10), REQUIRED when the member is present. `predicate.verdict` equals
`sessionLogVerdict.verdict`. `predicate.block` stays `{status: "missing", reason: "block_missing"}`,
since the block is missing, and `predicate.claims` stays empty.

**New reason, DRAFT (section 16):** `head_not_in_session_logs`.

**What it shows.** The title and conclusion print the verdict as for any record, and the exit status
follows `predicate.verdict` as it does for every record. Under the verdict, the reference checker
prints `no handback block: verdict from <n> session log(s)`, where `<n>` is the number of logs an
adapter read, followed on a verdict that is not `pass` by the reasons in brackets. Then it prints a
remedy for each reason a person can act on. For `head_not_in_session_logs` the remedy is to give
the log of the session that made the head commit, or to add a handback block.

**Re-running.** Offline verify recomputes the observed claims, `sessionLogVerdict`, its digest and
`predicate.verdict` from the recorded block status, `evidence.sessionLogs` and the rest of the
recorded evidence. A difference names the member: `/predicate/sessionLogVerdict`,
`/predicate/digests/sessionLogVerdict` or `/predicate/verdict`. A record that carries the member
outside the scope above fails verify, naming `/predicate/sessionLogVerdict`, and so does one in the
scope without it.

**What it newly publishes.** Nothing beyond D.17.6.

#### D.17.10 A converted transcript, and the file list with no block

This subsection is DRAFT. It changes no rule of D.17.9 and no rule of the extractor's rules.

**Why.** A customer should get a check without asking the agent for a block. A harness's own
transcript names no commit and keeps every command line and absolute path, and with no block the
file list was not read, so a log's writes could not be settled. Everything needed is in the
transcript or in the local git repository.

**The file list with no block.** With session logs and a `missing` block, the checker reads the
pull request's files once, by the same read and route as with a block (section 7.3), into
`evidence.files`. Nothing else a block needs is read. A list that cannot be read, or is cut short,
is recorded as such and leaves each write it cannot settle `unverifiable` (D.17.4); it never makes a
verdict `pass`. With a block, or with no logs, the reads are as before.

**The trimmed form.** A log whose top-level `dunstanSessionLog` is the string `"0.1"`:

- names each written path relative to the repository's root. Such a path is mapped as it is when it
  does not start with `/` and holds no empty, `.` or `..` segment and no NUL; any other is
  unmapped. `--session-log-root` is not read for it;
- names a shell command by `tool_input.commandClass` (`test`, `build`, `lint` or `unclassified`)
  and, for a class the rules give, `tool_input.commandPattern`, the id of the pattern that matched.
  Where `tool_input.command` is absent, the extractor reads the class and pattern back as they are
  when the pattern is one of that class's in the rules, and as `unclassified` otherwise. It never
  reads a class a pattern does not name;
- is otherwise a session log as D.17.1 gives one. A log without the member, or with another value,
  is read exactly as before.

**Converting a transcript.** The reference tool is `dunstan session-log --from <transcript.jsonl>
[--repo-root <dir>] [--base <ref>] --out <log.json>`, run on the agent's machine, in the
repository's checkout. It reads the transcript and local git, and nothing else: no network and no
model. One transcript gives one log. It writes the trimmed form, with no prompt, answer, thinking,
file content, tool output or command text. A written path outside the repository is dropped and
counted, and every tool other than a write or shell tool keeps its name and no input.

**Where its commits come from.** From git, never from the transcript's text (D.17.2: nothing is read
from a tool's output). Of the commits `merge-base(base, HEAD)..HEAD`, the log's `affectedEntities`
names each one whose committer time falls inside one of the session's completed shell calls: from
the call's `preToolUse` timestamp to its `postToolUse` timestamp, both truncated to whole seconds as
git keeps them, both ends included. A shell call with no result has no window.

What this shows, and what it does not:

- A commit amended or rebased away is not on the branch, so it is not named; a session that commits
  and then amends names only the final commit.
- A commit a person makes outside every shell call of the session is not named.
- A person who commits while one of the agent's shell calls is running, a long test run included, is
  counted as the session's. So is every commit a rebase run inside a shell call rewrites, a person's too, since a
  rebase sets each commit's committer time to the time it ran.
- A commit made inside a shell call, on a clock that differs from the transcript's, can fall outside
  every window and not be named.

**What a `pass` from logs shows.** With no block, a `pass` (D.17.9) shows that the pull request's
head commit came from a logged session and that no commit a log names is missing from the pull
request. It does not check test counts, and it does not read the report's prose.

### D.18 Review blocks: commits declared after the handback's head

This subsection is DRAFT, as is everything under DRAFT 0.2.0. It changes the verdict of a record
with review blocks, and of no other record.

**Why.** A handback block names the head the agent pushed. When a reviewer or the operator pushes
commits after it, the pull request's head moves on. By the operator's ruling of 2026-12-18, the
agent's block is never rewritten or moved: each later push is declared in a review block of its
own, after it. A checker that read only the handback block gave every such pull request
`head_mismatch` and an `undeclared_file` row for each file the later commits changed. Such a red
reads as a false claim when it is a declared review commit.

**Whose claim it is.** A review block is the claim of the reviewer or the operator who pushed, and
the record keeps it as theirs. It is never merged into the handback block, never becomes one of
`predicate.claims`, and nothing that counts the agent's claims counts it. It changes the handback
block's rows only as "When the chain holds" below says, and only when the chain holds.

**The block.** A fenced block whose opening fence's info string is exactly `dunstan-review`, found
by section 3's line algorithm, after the one handback fence, one per push, in push order. A review
fence before the handback fence is not read, and none is read when the report has no handback
fence, or more than one. Its content is one JSON object, read as section 5 reads a block (strict
JSON, no duplicate member, depth at most 32), with exactly these members:

| Member | Meaning |
| --- | --- |
| `"dunstanReview": "0.1"` | The format version. Another `major.minor` is `unsupported_version`. |
| `fromCommit` | The head the block before it names: the handback block's `headCommit`, or the previous review block's `headCommit`. |
| `headCommit` | The head after this push. |
| `commits` | One `{"sha", "pushedBy"}` per commit in `fromCommit..headCommit`, oldest first; `pushedBy` is `reviewer` or `operator`. At least one. |
| `filesChanged` | Every path those commits change, each once; a renamed file under its new path, as GitHub's commit API reports it. |
| `tests` (optional) | The handback block's `tests` shape, from a run at `headCommit`. Context only: no row checks it in this draft. |

Both shas are full 40-character lowercase hexadecimal. `$defs/reviewBlock` of
`record-0.2-draft.schema.json` is the block's schema. A block that fails it, or whose fence is
never closed, is invalid, with section 5's error codes.

**A merge of the base.** A commit with two or more parents, exactly one of them a pull request
commit, merges the base into the pull request. It brings in only the base's commits: no block
lists it or them, and the files they change are not counted.

**What is read.** Only when a review block is found after a found handback block, every review
block is valid, and the subject is a GitHub pull request. The pull request's commits, read in full
as section 7.4 reads them (a list shorter than the count GitHub gives is unreadable). GitHub's
comparison from the handback block's `headCommit` to the pull request's head, 100 commits a page,
each commit's sha and parents, and its status; a comparison that lists fewer commits than its total
is recorded as not complete. When it is complete and the handback block's head is an ancestor of
the pull request's head (status `ahead`), each commit of it that is a pull request commit and not
a merge of the base, read with GitHub's commit API, 100 files a page: the names of the files it
changes, and whether that list was read in full (a list that fills 30 pages may have been cut).
Beside them, the agent's own changed files: GitHub's comparison from the pull request's `base.sha`
to the handback block's `headCommit` (`base...head`), its `files` list, which GitHub gives on the
first page only, read from that page. Each file counts under its name and, for a rename, its
previous name. The list is read in full unless GitHub gives no `files` list or lists 300 files, its
limit; a comparison that cannot be read, or a pull request with no `base.sha`, leaves the agent's
files unread.
Never a patch, a file's contents or a commit message.

**The chain rule.** The chain holds when all of these are true, checked in this order; the first
that is false is the mismatch the record names:

1. Every review block is valid (`review_block_invalid`).
2. The first block's `fromCommit` is the handback block's `headCommit`, and each later block's
   `fromCommit` is the previous block's `headCommit` (`from_commit_differs`).
3. The last block's `headCommit` is the pull request's head (`head_not_reached`).
4. The commits were read (`review_commits_unread`, with the reason of section 16 the read gave),
   the comparison was listed in full (`commit_list_truncated`), and the handback block's head is an
   ancestor of the pull request's head (`start_not_ancestor`).
5. For each block, in order: its `commits` are git's commits in `fromCommit..headCommit` (those of
   the comparison reachable from `headCommit` and not from `fromCommit`), merges of the base and
   commits that are not pull request commits left out. No listed commit is outside that range
   (`commit_not_in_range`), none is listed twice (`commit_listed_twice`), none of the range is
   missing (`commit_not_declared`, naming the first in the comparison's order), and none is listed
   before one of its ancestors (`commit_order_differs`).
6. For each block, in order: every commit of its range had its file list read in full
   (`commit_files_truncated`), and its `filesChanged` is exactly the set of paths those commits
   change: no changed path is missing (`file_not_declared`) and none listed is unchanged
   (`file_not_changed`), each naming the first in code-unit order.

**When the chain holds.** The handback block's head row (section 7.2), whose `headCommit` is the
chain's start, passes, with the pull request's head observed; the record states that the head was
reached through the chain. A pull request file's `undeclared_file` row is dropped only when all of
these are true: a review block's `filesChanged` lists it, the agent's own changed files were read
in full at the handback block's `headCommit`, and the path is not among them. Each path dropped is
listed in the chain's `declaredByReview`, outside the handback block's claim rows. A path the
agent's own commits changed keeps its `undeclared_file` row, whoever also touched it: a reviewer
who fixes a file the agent changed without declaring it does not turn the agent's omission into a
pass. When the agent's changed files are unread or not read in full, no row is dropped (fail
closed): the head row still passes through the chain, every `undeclared_file` row stays, and
`declaredByReview` is empty. Every other row is checked exactly as section 7 says. A path the
handback block declares and the pull request does not change still fails with
`declared_not_changed`: a review block never hides a false claim of the agent's.

**When it does not hold.** The claim rows and the verdict are those of the handback block alone,
as section 7 gives them (`head_mismatch`, `undeclared_file`), and the record names the first
mismatch, with the commit or path it is about.

**The record.** A record with a found block and at least one review block after it is a DRAFT
record (D.2). `predicate.reviewChain` is `{held, reason?, blocks, commits, declaredByReview, head,
mismatch}`. `blocks` holds each review block in report order: `{status: "found", sha256, value}`,
`sha256` over the JCS bytes of `value` (section 10), or `{status: "invalid", reason:
"review_block_invalid", errors, sha256: null, value: null}`. `commits` is the number of commits
the found blocks list. When the chain holds, `held` is `true`, `head` is `{from, to}` (the handback
block's head and the pull request's head), `declaredByReview` the pull request's files a block
lists that were dropped by the rule above, in code-unit order, and `mismatch` null. When it does not, `held` is `false`, `reason` is
`review_chain_gap`, `head` null, `declaredByReview` empty, and `mismatch` is `{kind, block,
value}`: the rule's name for it, the index of the block it is in (null for one of no block), and
the commit, path or reason it names (null for none). `digests.reviewChain` is the SHA-256 over the
JCS bytes of the member, REQUIRED with it. The evidence gains `reviewCommits`:
`{status: "ok", from, to, comparison, complete, pullRequestCommits, commits}`, each commit
`{sha, parents, files?, filesComplete?}`, or `{status: "unreadable", source}` with `source`
`compare`, `pull_request_commits` or `commit`; `digests.evidence` covers it. The evidence gains
`agentFiles`, read with `reviewCommits`: `{status: "ok", base, head, complete, listedByReview}`,
where `base` is the pull request's `base.sha`, `head` the handback block's `headCommit`,
`complete` whether the agent's file list was read in full, and `listedByReview` the paths the found
review blocks list that are among the agent's changed files, in code-unit order, each once; or
`{status: "unreadable", source: "compare"}`, or `{status: "unpopulated", field: "base.sha"}`.
`digests.evidence` covers it. The record keeps no other path of the agent's comparison and no
count: the drop decision needs only these, so offline verify recomputes it from them. A record of a
report with no review block, 0.1 or DRAFT, is written exactly as before.

**New reason (section 16):** `review_chain_gap`.

**What it shows.** Under the verdict, the reference checker prints one line when review blocks were
read: how many, how many commits they declare, and whether the chain held; when it held, also that
the agent's own changed files were not read in full, or how many files a review block lists that
the agent's own commits also changed; when it did not, the reason, the mismatch and the block it is
in, and that the verdict is the one without them. The
Action prints the same as a row under the verdict.

**Where it is read.** `dunstan check` and the Action read review blocks on GitHub; so does the MCP
tool, from a report given as text. A GitLab merge request, a block given as an object, and a
hosted check read none in this draft: the hosted Worker's route allowlist admits neither the paged
comparison nor the commit read, and it validates with the 0.1 schemas only. A hosted record of a
report with review blocks is the record without them.

**Re-running.** Offline verify recomputes each found block's SHA-256 from its recorded value, the
chain from the recorded blocks, the recorded handback block and the recorded evidence, its digest,
and the claims with the recomputed chain. A difference names the member:
`/predicate/reviewChain/blocks/<i>/sha256`, `/predicate/reviewChain`,
`/predicate/digests/reviewChain` or the claim row. As in D.8, an online re-run of a DRAFT record
is not defined.

**What it newly publishes.** Beyond section 14: the review blocks as written, and the names of the
files each commit after the handback block's head changes, with each commit's parents, and which of
the paths the review blocks list the agent's own commits changed.

### D.19 CI failures the block does not declare

This subsection is DRAFT, as is everything under DRAFT 0.2.0. It adds no claim row and changes no
verdict.

**Why.** The checker reads the check runs at the head only when the block declares `checks`
(section 6), and compares a `junit` record's failed test cases only when a `tests` entry declares
`failures` (section 7.5). A block that declares only `headCommit` and `filesChanged` can pass on a
head whose test job failed, and the record then holds nothing that shows the failure. That is
correct as a verdict: a pass covers the claims the block declares (section 8.2). This subsection
makes such a failure visible beside the verdict, as a finding of its own, never folded into it. It
is worked out from the block and from CI's own record; the report's prose is not read.

**Given.** Only when the consumer asks: `dunstan check --ci-failures`. Without it nothing here is
read, recorded or printed. GitHub only in this draft, and the CLI only: no Action input, MCP tool
option or hosted read, and `dunstan rerun` does not ask for it.

**What is read.** Only for a found block. The check runs at `headCommit`, with the workflow runs
listing, exactly as section 6 reads `checkRuns`, whether or not the block declares `checks`. When
`checks` is declared, that read is the one section 6 already makes: the check runs of one head are
never read twice. For each `junit` record the block declares, the failed test cases its
`testRecords` entry already holds (section 7.5); nothing more is read for them. No other read, and
no read at all without the option.

**Counted runs.** The runs section 7.5 counts: the latest run per key, less the runs the checker
excluded and the earlier runs of an excluded run's identity. The checker's own run and its earlier
runs are not counted.

**A failure.** Either of:

- a completed counted run whose conclusion is not in section 7.5's closed list of conclusions that
  do not fail (`success`, `skipped`, `neutral`): `failure`, `cancelled`, `timed_out`,
  `action_required`, `stale`, `startup_failure`, no conclusion, and any conclusion this
  specification does not name;
- a candidate run of a declared `junit` record whose `failed` is above 0. Each such run is one
  failure, named by the record and its run id. A record whose read is not `ok` adds no failure and
  takes nothing away: the job that writes it is a check run, counted above.

**Declared.** A failing check run is declared when the block declares `checks`, with any member:
section 7.5's `checks` rows settle it, and a false declaration shows there as a fail, not here. A
record's failures are declared when a `tests` entry naming that record declares `failures`: its
count row settles them.

**The finding.** One of four states, decided in this order:

1. `not_declared`: at least one failure is not declared. This wins over every other state: a
   failure found is a fact, even beside an unreadable read or a run still in progress.
2. `unverifiable`, with the reason section 7.5 would give, when the check runs cannot show every
   failure: `source_unreadable:check_runs`, `source_unreadable:workflow_runs`,
   `evidence_field_unpopulated:checkRuns` (a section absent from evidence written by hand),
   `check_runs_not_at_head` (read at a `headCommit` that is not the pull request's head),
   `no_check_runs`, `checks_incomplete` (a counted run not completed), and, where no failure was
   found, `no_succeeded_check_runs` (no counted run concluded `success`). Never `none`.
3. `declared`: failures were found, and every one is declared.
4. `none`: every counted run completed, at least one concluded `success`, none failed, and no
   declared `junit` record shows failed test cases.

**Never.** No claim row, no change to the verdict or to the exit status, and no change to how the
`checks` and `tests` rows are computed: they read the same evidence as without the option. The
report outside the block is not read, by a model or by the advisory extractor (D.11). The class is
always named with the words "in the handback block" ("CI failure not mentioned in the handback
block"), so it never says what the prose does or does not say. A finding is not a claim, and not
evidence that a claim holds.

**The record.** With the option and a found block, `evidence.checkRuns` is written even when the
block declares no `checks`; that is the one case in which a record holds `checkRuns` without a
`checks` claim (section 6's table is unchanged). The finding is the predicate member `ciFailures`:
`{state, reason?, countedCheckRuns, failures}`. `reason` is present exactly when `state` is
`unverifiable`. `countedCheckRuns` is the number of counted runs, or `null` when the check runs
could not be counted. `failures` lists every failure found, declared or not: the check runs first,
in ascending `id`, each `{kind: "check_run", id, name, conclusion, declared}`; then the records, in
`testRecords` order and each record's runs in ascending `runId`, each `{kind: "test_record",
record, runId, failed, declared}`. `digests.ciFailures` is the SHA-256 over the JCS bytes of the
member (section 10), REQUIRED with it; `digests.evidence` covers `checkRuns`, as it covers every
section. A record that holds `ciFailures` is a DRAFT record (D.2) and validates against
`$defs/ciFailures` of `record-0.2-draft.schema.json`. A record of a report with no found block is
written as without the option.

**What it shows.** After the verdict, as context (section 8.3), the reference checker prints one
of:

- for check runs: `CI failure not mentioned in the handback block: <n> failing check run(s) at
  <sha12>: <name> (<conclusion>), ...; the block declares no checks. Not part of the verdict; the
  report's prose is not read.`
- for each record run: `CI failure not mentioned in the handback block: record <workflow> / <job> /
  <artifact> / <path>, run <runId>: <failed> failed; its tests entry declares no failures. Not part
  of the verdict.`
- `CI failures: declared in the handback block (the checks and tests rows settle them).`
- `CI failures: none at <sha12> (<k> counted check runs, all completed).`
- `CI failures: unverifiable (<reason>).`

Names a check run gives are printed with control characters escaped.

**What it does not show.** That the failure matters, or that the agent saw it: a flaky job or an
unrelated required check fails the same way. That the prose of the report is silent about it: the
prose is not read. Nor anything about a head other than `headCommit`, or about checks a workflow
the pull request changed no longer runs (section 8.3).

**Re-running.** Offline verify recomputes `ciFailures` from `block.value` and the recorded evidence,
and its digest, and refuses a record whose finding or digest differs, naming
`/predicate/ciFailures` or `/predicate/digests/ciFailures`; the claims and the verdict are
recomputed without it. As in D.8, an online re-run of a DRAFT record is not defined.

**What it newly publishes.** Beyond section 14: the names, statuses, conclusions and ids of the
check runs at the head, with their check suites, apps and workflow runs, which a 0.1 record holds
only when the block declares `checks`.

## Survey 0.1: the settleability report

> **Informative.** Promoted from DRAFT by the operator on 2026-11-15, unchanged but for its
> format's name (S.5). Nothing in this section changes the block, the record, a claim row or a
> verdict. Sections 1 to 17, DRAFT 0.2.0 and their schemas stand as written. The reference
> implementation is `src/survey/`, `src/remedy/` and `src/pipeline/survey.ts`; the guide is
> `docs/survey.md`.

### S.1 Scope

A survey checks a repository's recent closed pull requests the way a single check does. It reports
how many of their claims the record could settle, why it could not settle the rest, and what would
let it. It reports settleability. It does not judge a report, its author or the work.

### S.2 Selection

The pulls listing (`state=closed`, `sort=created`, `direction=desc`, 100 per page) is read page by
page, at most `MAX_PAGES` (100) pages. After each page the reader stops for the first of these that
holds: the page could not be read (`listing_unreadable`); the selection is full
(`selection_full`); `--since` is set and a listed pull request was created before it
(`since_reached`); the page held fewer than 100 (`listing_ended`). A reader that reaches the bound
without stopping records `page_bound`. The selection is the listed pull requests created on or
after `--since` (00:00:00Z) and opened by one of `--author` (compared without case), in listing
order, the first `--last` of them. The listing is paginated by offset, newest created first, so it
can move between two page reads. A pull request created after the last item already read that
closes between two reads shifts the later items back: the next page repeats a pull request an
earlier page listed, and the pull request that closed is not listed. A pull request that reopens
between two reads, inside the range already read, shifts the later items forward: the next page
skips one, with no repeat. A read is one pass over the listing from page 1 by these rules. A page
that repeats an earlier item of its read abandons that read: no further page of it is read, and a
new read starts from page 1, where the pull request that closed is now listed. The listing is read
at most 3 times (`LISTING_READS`); the third read is never abandoned and keeps its repeats. A read
that ends before any page repeats is the one used, and the selection is from the last read; an
abandoned read contributes nothing to it. When the read used repeated nothing, no pull request that
closed during it was left out by a shift, unless one also reopened during it: a close and a reopen
in the range already read cancel, so no page repeats and the pull request that closed is not
listed. One that reopened during it can also have been skipped without a sign. Each number is kept once, at its first occurrence, in listing order, and the stop
rules and the selection apply to that deduplicated list. Every page is recorded with its request,
the SHA-256 of its body, its read time, its count, how many of its items repeated an earlier one of
its read (`duplicates`) and, if it failed, its error. The listing records the sum of the read used's
pages' duplicates, and each abandoned read's pages (`abandoned`). Every pull request the read used
listed is recorded once, with its number, creation time, author and whether it merged.

### S.3 Entries

Each selected pull request gets exactly one entry, in selection order. The entry holds the record a
check of it writes (sections 6 to 10, or DRAFT 0.2.0 with advisories), or no record and one reason:
`pull_request_unreadable`, `pull_request_moved`, `rate_limited` (the pull request read gave up on a
rate limit) or `report_unavailable` (the named comment author has none, or the comments could not
be listed). No selected pull request is dropped.

### S.4 The aggregate

The aggregate is a pure function of the entries, the reader (S.5) and survey mapping 0.3. Each
claim row has a type:

| Claim row | Type |
| --- | --- |
| head | T1 |
| scope (each file, and each omission) | T2 |
| `/tests/i/count` | T3 |
| `/tests/i/failures` | T4 |
| `/checks/total` | T5 |
| `/checks/allSucceeded`, `/checks/noneFailed` | T6 |
| `/mergedAt` | T7 |
| `/deployedAt` | T8 |
| references | R |

Each row also has a column. `pass` is supported and `fail` is contradicted. `unverifiable` with
`record_not_found`, `no_comparable_record_field` or `local_run_not_in_record` is not
record-checkable. Any other `unverifiable` is unverifiable. The two rates are:

- the cannot-settle share, (unverifiable + not record-checkable) / all claims;
- the contradicted share of settled claims, contradicted / (supported + contradicted).

Each rate carries its numerator, its denominator, its value and its Wilson score interval at 95%
(z = 1.96). The value and the bounds are four-decimal strings, or null for a zero denominator. The
aggregate also counts pull requests by block status and by no-record reason. It lists each reason
a claim could not be settled, with its count and its remedy line (`src/remedy/remedies.ts`), worded
for the reader: the artifact line differs with and without a token. When the survey ran the
advisory reader, it counts the reader's notes by note. Advisory notes never enter either rate. A
change to a type, a column or a remedy line is a new mapping version. Mapping 0.2 differs from 0.1
in the remedy lines, now one table with the claims table's and a function of the reader, and in
counting `local_run_not_in_record` as not record-checkable. Mapping 0.3 differs from 0.2 only in a
remedy line for `record_producer_changed_by_pr` (spec 0.1.10), which is unverifiable: the record
exists, and the pull request wrote it.

### S.5 The survey record

A survey record has `format` `"dunstan-survey-0.1"` and validates against
`spec/schema/survey-0.1.schema.json`. Checkers 0.1.13 to 0.1.22 wrote the DRAFT name,
`"dunstan-survey-0.1-draft"`; a record of that name and the same shape still validates and
verifies, and its summary still says DRAFT. It holds the checker identity, the selection (its
parameters, its reader, the listing and the selected numbers), the entries, the aggregate, and the
commands to verify it offline and to run it again. `selection.listing.abandoned` holds one item per
abandoned read (S.2), in order, each `{"pages": [...]}` with pages of the shape the listing's pages
have, the last of them the page that repeated; it holds no pull request list, has at most 2 items,
and is `[]` when the first read was used. The reader, `selection.reader`, is
`{"authenticated": <boolean>}`: whether the survey read GitHub with a token. The token itself is
never recorded. Without one GitHub serves no artifact and answers no GraphQL query, so every tests
claim naming a `junit` record and every `closes` claim is unverifiable, and the summary says so in
its first lines. Its `digest.sha256` is the SHA-256 of the JCS bytes (section 10) of the survey
record without `digest`. It holds no file contents and no report text beyond what its embedded
records hold.

### S.6 Verifying a survey record

A verifier works offline. It validates the survey record against its schema and verifies each
embedded record as section 12 does. It checks that each embedded record is of its entry's pull
request and was written by the survey's checker. It checks that the listing holds no number twice,
that its duplicates are the sum of its pages', that the pages' items are the listed pull requests
plus the duplicates, and that the listing was read exactly as far as S.2 stops it. It checks the
reread rule: at most 2 abandoned reads; in each, pages numbered 1, 2, … without a gap, no page
before the last with duplicates or an error, and a last page with duplicates above 0 and at most its
items; 2 abandoned reads when the read used has duplicates; and every page of a read no later than
the next read's first page. An abandoned read holds no pull request list, so the verifier cannot
recompute its stop rules. It recomputes the selection, the aggregate and the digest, and reports
each member that differs. The survey record verifies only when all of them match.

What a verified survey record proves is its internal consistency: the selection, the entries, the
aggregate and the digest follow from what it records, and every embedded record verifies. A survey
record is unsigned and holds only the digests of the listing's bodies, so verifying it does not
prove that the recorded listing is what GitHub returned, nor that an entry with no record was
unreadable for its recorded reason. A writer could leave a pull request out and still produce a
record that verifies. An honest run can also miss a pull request that reopened between two page
reads, or, when all 3 reads repeated, one that closed during the last (S.2): `duplicates` counts
only the closes that caused a repeat, and `0` does not prove the listing held still. To trust a survey's completeness, run it again online
(`rerun.online`).

## GitLab profile 0.1

> **Normative since 0.1.13**, by the operator's ruling of 2026-11-15 (section 17). It was a DRAFT
> from 2026-11-10. Sections 1 to 17, `handback-block-0.1.schema.json`, `record-0.1.schema.json`
> and every 0.1 verdict stand as written, and a record of a GitHub pull request is written exactly
> as it was before this section. The key words of section 1 bind a checker that reads a GitLab
> merge request. The reference implementation is `src/evidence/gitlab.ts`; the operator's rulings
> on the draft's open questions are in G.9.

### G.1 Scope

A GitLab merge request is checked as section 6 checks a GitHub pull request: the same block, the
same claim rows (section 7), the same verdict (section 8) and the same record (section 9), with
the evidence read from GitLab's REST API (`https://<host>/api/v4`). The checks in `src/check/` are
unchanged and do not know which forge the evidence came from: a verdict is the same function of
the block, the evidence and the subject repository on either forge. This profile maps every
evidence section of section 6: `pullRequest`, `files`, `closingReferences`, `references`,
`closeEvents`, `checkRuns`, `testRecords` and `deployments` (G.3). What has no GitLab equivalent is
listed in G.6.

In this profile, "the merge request" is the subject, and where section 6 or 7 says "pull request"
it means the merge request. A project is named by its full path, `group/subgroup/.../project`: up
to 20 levels of groups and then the project, each segment of the characters GitLab allows. That is
the GitLab schema's `repository` pattern (G.2), which admits every path the 0.1 `repository`
pattern admits. The path the invocation names MUST be the one the merge request read names
(`references.full` less its `!<iid>`), compared case-insensitively as GitLab compares paths; a path
GitLab resolves to another project, one renamed or transferred, gives no record. A block names an
issue as the 0.1 block schema admits, `#N` or `<owner>/<repo>#N`: an issue of the subject project
is `#N` at any depth, and a block that names another subgroup project's issue in full is not a
valid 0.1 block (G.9).

### G.2 The record

A record of a merge request has `predicateType` `https://barglabs.ai/dunstan/record/v0.1-gitlab`
and `spec` `"<0.1 version>-gitlab-0.1"` (`"0.1.13-gitlab-0.1"`), and validates against
`spec/schema/record-gitlab-0.1.schema.json`. A record written while the profile was a DRAFT, by
checkers 0.1.18 to 0.1.22, has `predicateType`
`https://barglabs.ai/dunstan/record/v0.1-gitlab-draft` and `spec`
`"<0.1 version>-gitlab-0.1-draft"`; the schema admits that pair too, never one name of each, and
such a record still verifies. That schema refers to the 0.1
schema for every member the two share. It differs from 0.1 in these members only:

- **`predicate.subject.forge`**, REQUIRED in a GitLab record: `{"kind": "gitlab", "host":
  "<host>"}`, where `host` is the GitLab instance's lowercase DNS name, `gitlab.com` unless the
  invocation names a self-managed host. This is the one member a GitLab record adds. A record
  without it is a GitHub record, as every record written before this section is, so a GitHub
  record does not carry it and its bytes do not change.
- **The head commit's subject entry** (section 9.1): `{"name":
  "git+https://<host>/<full path>@<sha>", "digest": {"gitCommit": "<sha>"}}`.
- **A project's full path and an issue reference** (G.1): `predicate.subject.repository` is the
  schema's `repository`, and every issue reference in `closingReferences`, `references` and
  `closeEvents` is its `issueRef`, `<full path>#<iid>`. The schema restates those three evidence
  sections with that pattern and takes every other evidence section from 0.1 by reference. Both
  patterns admit every value 0.1's admit, so a GitLab record written before this change still
  validates; `record-0.1.schema.json` and the block schema are unchanged.
- **`predicateType` and `spec`**, as above, so that a consumer of 0.1 records refuses a GitLab
  record rather than reading it as GitHub's.

`predicate.subject.repository` is the project's full path as the merge request read names it
(G.3), `predicate.subject.pullRequest` is the merge request's `iid` (its number within the
project, `!<iid>`), and `headSha` and `mergeSha` are as section 9.3 gives them. `#N` in a block
names issue N of that project. GitLab numbers issues and merge requests apart, so `#N` is never a
merge request.

**The report.** The invocation names the report as for GitHub (section 3): a file, standard
input, or the merge request's description, which is its body. A description report is recorded
as `kind` `pr-body` with the locator `GET /api/v4/projects/<id>/merge_requests/<iid>#description`,
where `<id>` is the project's full path, URL-encoded (`example-org%2Fexample-repo`). A comment by
its author is not read (G.9, question 8).

The record keeps `kind` `pr-body` for a description report, and the claims table a person reads
names it "merge request description".

### G.3 Evidence

Every read is `GET https://<host>/api/v4/...`. A locator is the method and the path from
`/api/v4`. A paginated read asks for `per_page=100&page=<n>` and is read page by page until a page
holds fewer than 100 items, to the bound of 100 pages (`MAX_PAGES`). A listing that reaches the
bound, or has any page unreadable, makes its section unreadable, as in section 6. The source kinds
are section 6's.

| Section | GitLab source and fields |
| --- | --- |
| `pullRequest` | `GET /projects/<id>/merge_requests/<iid>` (kind `pull_request`). `state`: `opened` is `open`, unmerged; `closed` is `closed`, unmerged; `merged` is `closed` with `merged` `true`; any other value (`locked`, a merge in progress) is unparseable. `mergedAt`: `merged_at`. `headSha`: `sha`. `mergeSha`, by merge method, when merged: for a merge with a merge commit, squashed or not, `merge_commit_sha`, the merge commit; for a squash merged by fast-forward, `squash_commit_sha`, the squash commit, since GitLab gives no `merge_commit_sha`; for a fast-forward merge without a squash, `null`, since GitLab states no merged commit, and the head is never put in its place. That is: `merge_commit_sha` when GitLab gives one, else `squash_commit_sha` when it gives one, else `null`. Not merged: `null`. `changedFiles`: the number of distinct paths the diffs listing (next row) gives, not `changes_count`, which GitLab caps as a string (`"1000+"`). The project's full path is `references.full` less its `!<iid>`, and MUST be the path read (G.1), else the answer is unparseable. |
| `files` | `GET /projects/<id>/merge_requests/<iid>/diffs`, every page (kind `pull_request_files`), read with the merge request. Each entry: `path` `new_path`; `status` `added` when `new_file`, `removed` when `deleted_file`, `renamed` with `previousPath` `old_path` when `renamed_file`, else `modified`. `complete` is `true` only when `changes_count` is a decimal integer equal to the number of distinct paths listed: a capped or absent `changes_count` gives `false`. The listing's answer carries each file's diff, as GitHub's files listing carries its patch; the checker keeps the paths, the flags and the body's SHA-256, never the diff. |
| `closingReferences` | `GET /projects/<id>/merge_requests/<iid>/closes_issues`, every page (kind `closing_references`): each issue as its `references.full`, `<namespace>/<project>#<iid>`, so an issue in another project is named with its own project. An item without one, or with one that is not an issue reference the GitLab schema admits (an external tracker's issue), is unparseable. |
| `references`, an issue | The project, `GET /projects/<project>` (kind `repository`), once per project other than the subject's, as section 6 reads a repository; then `GET /projects/<project>/issues/<iid>` (kind `issue`). An answer is `exists: true`, and its `references.full` MUST name the issue read, compared as section 7.4 compares issues, else it is unparseable. **GitLab has no `exists: false` for an issue**: it answers 404 for a confidential issue the reader may not see and for a project whose issues are off, so a 404 is `unreadable` with kind `issue`, and a `cites` or `closes` of an issue never fails `not_found` on GitLab. **GitLab has no `resolvedAs`**: a moved issue is answered as itself, closed, with `moved_to_id`, never as a redirect, so `resolvedAs` is never recorded. |
| `references`, a commit | `GET /projects/<id>/repository/commits/<sha>` (kind `commit`): 404 or 410 is `exists: false`, since the merge request's diffs were read from the same repository; any other failed answer is `unreadable`. `reachableFromHead`: `true` for the head itself; otherwise `GET /projects/<id>/repository/merge_base?refs[]=<sha>&refs[]=<head>` (kind `compare`), whose `id` equals the commit exactly when the commit is an ancestor of the head. |
| `closeEvents.pullRequest` | `baseRef`: the merge request's `target_branch`, from its read. `defaultBranch`: the subject project's `default_branch`, `GET /projects/<id>` (kind `repository`; `null` when the answer gives `null`). `commits`: every `id` of `GET /projects/<id>/merge_requests/<iid>/commits`, every page (kind `pull_request_commits`). GitLab gives no count to compare the list with, so the listing read to its end is the list. |
| `closeEvents.targets` | Per target, as section 6 chooses them: `GET /projects/<project>/issues/<iid>` (kind `issue`) gives `type` `issue` and `state`, `open` for `opened` and `closed` for `closed`. Its events are `GET /projects/<project>/issues/<iid>/resource_state_events`, at most 10 pages (kind `issue`): each item whose `state` is `closed`, in the order GitLab lists them, as `{at, closer}`. `at` is its `created_at`. `closer` is `{kind: "pull_request", ref: "<namespace>/<project>#<iid>"}` from its `source_merge_request` (the project from its `web_url`, `https://<host>/<namespace>/<project>/-/merge_requests/<iid>`), else `{kind: "commit", oid}` from its `source_commit`, else `null`. GitLab names no other closer, so `{kind: "other"}` is never recorded. |
| `checkRuns` | The operator's ruling (2026-11-10): a merge request's check runs are the latest jobs of its head pipeline, excluding the checker's own job. The head pipeline is the merge request read's `head_pipeline` (its `id` and `sha`). With none, the section is `{"status": "unpopulated", "field": "head_pipeline"}`; with one whose `sha` is not the block's `headCommit`, it is `{"status": "unpopulated", "field": "head_pipeline_not_at_head_commit"}`, and nothing more is read for it. Otherwise: `GET /projects/<id>/pipelines/<pipeline>/jobs?include_retried=false`, every page, which gives each job at its latest attempt, and `GET /projects/<id>/pipelines/<pipeline>/bridges`, every page, the trigger jobs, each by its own status (both kind `check_runs`). Each job and bridge is a run: `id` its `id`, `name` its `name`, and `status` and `conclusion` from its `status` by the job status table below. `commit` is the pipeline's `sha`. `excludedIds` are the ids the invocation names (`dunstan check --exclude-gitlab-job <id>`, the checker's own `CI_JOB_ID`), as section 7.5's excluded runs are. No run records a check suite, an app or a workflow, so section 7.5 counts the latest run per name. A status the table does not list makes the listing unparseable and the section unreadable (`source_unreadable:check_runs`), never a pass. `checks.total`, `checks.allSucceeded` and `checks.noneFailed` are then section 7.5's, unchanged. |
| `testRecords` | A `junit` record names its GitLab source with the fields it has, so the schema is unchanged: `workflow` is the project's CI configuration file, `job` is the job's `name` in the head pipeline, `artifact` is `archive`, the job's artifacts archive (the zip its `artifacts:paths` upload; GitLab's `file_type` for it), and `path` is the JUnit XML's path inside that archive. Per distinct record, as section 6 chooses them: the head pipeline as for `checkRuns` (the same two `unpopulated` entries when there is none, or it is for another commit). The CI configuration file is the project's `ci_config_path`, or `.gitlab-ci.yml` where that is `null` or empty, from `GET /projects/<id>` (kind `repository`); an answer without the member is unparseable, since it cannot say which file ran. A `workflow` that is not that file gives no candidate run. The jobs are the `checkRuns` jobs listing (kind `check_runs`), read once. Each job named `job`, in `id` order, whose listing gives an `artifacts` item of `file_type` `archive`, is read: `GET /projects/<id>/jobs/<job>/artifacts` (kind `artifact`, locator suffix `#<path>`), the archive, and the file at `path` in it, counted by section 7.5's rules for a JUnit file. Dunstan counts the tests itself; GitLab's parsed test report (`file_type` `junit`, `/pipelines/<id>/test_report`) is never read. Each counted file is a run, `runId` the job's `id` (a retried job is a new job with a new id, so the id names the attempt) and `runAttempt` 1. A job not in the pipeline, an `artifact` other than `archive`, a job with no archive and no `artifacts_expire_at`, and an archive without `path` give no candidate run (`record_not_found`). A job whose listing gives no archive but an `artifacts_expire_at` (its artifacts expired), an archive whose download fails, and an archive or file that does not parse are unreadable (`source_unreadable:artifact`). Section 7.5's "A record the pull request produced" reads `files` for `workflow` first, as on GitHub: a merge request's pipeline runs the CI configuration file as the merge request has it, so one that changes it wrote its own evidence. |
| `deployments` | `GET /projects/<id>/deployments?environment=<environment>&order_by=id&sort=desc`, every page (kind `deployments`): the project's deployments to the named environment, each with its `id`, `sha`, `status`, `created_at`, `updated_at` and `environment.name`, which MUST be the environment asked for, else the item is unparseable. GitLab's listing has no commit filter, so the whole listing is read, to the bound of 100 pages; past it the section is unreadable. The entries are section 6's: every deployment of the head commit, and, for a merged merge request with a `mergeSha`, every one created at or after `mergedAt` and at or before `deployedAt.at`, to the second. `relation` is section 6's: `head`, `merge`, else, for a merged merge request, `descendant` or `unrelated` by whether `mergeSha` is an ancestor of the deployment's commit (`GET /projects/<id>/repository/merge_base`, kind `compare`, as for `references`), `unknown` when that read fails; for one not merged, `unrelated`. `successAt` is the deployment's `updated_at` when its `status` is `success` by the deployment status table below, else `null`. GitLab's deployment has one status, not a list of status events, and the API gives no time it became `success`; `updated_at` is no earlier than that time, so a deployment never reads as earlier than it was (G.9). A status the table does not list makes the listing unparseable and the section unreadable. Section 7.6 is then unchanged. |
| `sources` | As section 6. |

**The job status table.** A job's or bridge's GitLab `status` gives its run's `status` and
`conclusion` (section 7.5) by this closed list, `GITLAB_JOB_STATUSES` in `src/evidence/gitlab.ts`:

| GitLab `status` | `status` | `conclusion` |
| --- | --- | --- |
| `success` | `completed` | `success` |
| `failed` | `completed` | `failure`, whether or not the job is allowed to fail (`allow_failure`): the operator's ruling (2026-11-10) is that an allowed-to-fail job counts by its own status |
| `canceled` | `completed` | `cancelled` |
| `skipped` | `completed` | `skipped` |
| `manual` | `completed` | `skipped`. A manual job that was never run concludes `skipped`; this is a choice the operator may revisit (G.9) |
| `created`, `pending`, `preparing`, `waiting_for_resource`, `scheduled` | `queued` | `null` |
| `running` | `in_progress` | `null` |
| any other value | | unparseable: the section is unreadable |

A run that is not `completed` is read as section 7.5 reads GitHub's: it leaves `allSucceeded` and
`noneFailed` unsettled (`checks_incomplete`) unless a completed run already fails them.

**The deployment status table.** A deployment's GitLab `status` says whether it is a successful
deployment (section 7.6), by this closed list, `GITLAB_DEPLOYMENT_STATUSES` in
`src/evidence/gitlab.ts`:

| GitLab `status` | A successful deployment |
| --- | --- |
| `success` | yes: `successAt` is its `updated_at` |
| `created`, `running`, `failed`, `canceled`, `skipped`, `blocked` | no: `successAt` is `null` |
| any other value | unparseable: the section is unreadable |

A merge request read, or its diffs listing, that fails or answers in another shape gives no
record, as a pull request that cannot be read does (section 6). The diffs listing is read with the
merge request because `changedFiles` is taken from it.

Times are recorded as received and MUST be RFC 3339 UTC with a `Z` offset (section 1); any other
form is unparseable. Determinism is section 6's.

### G.4 The one-merge-request rule

Section 6's "One pull request" applies unchanged. After the evidence, the checker reads the merge
request and its diffs listing again, not as sources. If the head, the target branch, the state
(open, closed or merged), the project's full path, or any other member `pullRequest` holds differs
from the first read, it discards everything it read and checks once more from a fresh read. If the
merge request moves again it writes no record (`pull_request_moved`).

### G.5 What the checks read

Every section 7 rule reads the evidence as written above. Where GitLab has no equivalent, the
claim is decided by what the evidence holds, never by a guess:

- a `cites` or `closes` of an issue GitLab answers 404 for is `unverifiable` with
  `source_unreadable:issue` (G.3);
- `resolvedAs` is never recorded, so section 7.4's transferred-issue pass never applies;
- a merge request merged by fast-forward without a squash has `mergeSha` `null` (G.3), so section
  7.4 row 3 passes only on a commit closer that is one of the merge request's commits, and section
  7.6 counts only a deployment of the head.

### G.6 What has no GitLab equivalent

Every evidence section of section 6 has a GitLab source (G.3), so every claim of section 4 is
settled from GitLab as section 7 settles it from GitHub. A `local` test record, and a record of any
other kind, is decided as section 7.5 says, on either forge. These members and inputs have no
GitLab equivalent and are never recorded or read:

- an issue's `exists: false` and `resolvedAs` (G.3, G.5), and a `{kind: "other"}` closer;
- a check run's `checkSuiteId`, `appSlug`, `workflowPath`, `workflowName`, `workflowRunId` and
  `runAttempt`: a job has no check suite, app or workflow run, so section 7.5 keys each run by its
  name, and a retried job is left out of the jobs listing rather than numbered;
- a test record run's attempt, which is always 1, since a retried job is a new job (G.3);
- a deployment's status events: a GitLab deployment has one status, and `successAt` is its
  `updated_at` (G.3, G.9);
- a fast-forward merge's merged commit, when there is no squash (G.3, G.9);
- a comment by its author as the report (section 3), and the advisory (DRAFT 0.2.0), which
  `dunstan check` refuses on GitLab.

### G.7 Re-running

`rerun.offline` is `dunstan verify <record>` and `rerun.online` is `dunstan rerun <record>`, as
section 12 gives them. The record names its whole subject (`forge`, `repository`, `pullRequest`),
so neither command needs a flag. Offline verify recomputes the claims exactly as for a GitHub
record and checks the head commit's subject entry against `forge.host`. An online re-run reads the
same project's merge request again from `forge.host`, and the job ids the record excluded stay
excluded.

### G.8 Security and privacy

A GitLab record publishes what section 14 lists for GitHub, plus the GitLab host. The reader sends
no token by default. With `GITLAB_TOKEN` set it sends it as `Authorization: Bearer <token>`, a
header a fetch drops on a redirect to another origin. The token is never written into a record, a
source locator, a log line or an error message. No file contents are kept: the diffs listing's
diffs are digested with the rest of its body and never recorded, and the JUnit file a block's
`junit` record names is read from the job's artifacts archive only to be counted, as section 7.5
reads GitHub's artifact; its counts are recorded, never its text.

### G.9 The operator's rulings

The draft left these questions open. The operator ruled on them on 2026-11-15, each as the
reference implementation already behaves, so no verdict a DRAFT record gave changes.

1. A block that names an issue of another project in a subgroup in full
   (`group/subgroup/project#N`) is not a valid 0.1 block, since the block schema's issue pattern
   admits two segments; an issue of the subject project is `#N` at any depth. Widening the block's
   pattern is a change to the block format. **Ruled:** the block format is left as it is; such an
   issue is not declared in 0.1.
2. A fast-forward merge without a squash has no `mergeSha`, since GitLab states no merged commit
   for it. The head is the commit a fast-forward puts on the target when no rebase was needed, but
   the API does not say which case a merge was. **Ruled:** `mergeSha` stays `null` for it, and no
   claim reads it.
3. A `manual` job that was never run concludes `skipped` (the job status table), so it fails
   `allSucceeded` and does not fail `noneFailed`. Reading it as not completed instead would leave
   both unsettled while it waits. **Ruled:** it is `skipped`.
4. `successAt` is a successful deployment's `updated_at`, which is no earlier than the time it
   succeeded, since the API gives no such time. A later update to the deployment can only make it
   read later, never earlier, so it can fail a claim it should pass but never pass one it should
   fail. **Ruled:** `successAt` is `updated_at`; the error it allows fails closed.
5. The deployments listing has no commit filter, so the whole environment's listing is read, to
   the bound of 100 pages; an environment with more deployments is unreadable. **Ruled:** as
   stated.
6. A `junit` record's `artifact` is `archive`, the job's one artifacts archive. A name from the
   job's `artifacts:name` would read as GitHub's artifact name does, but the listing gives it only as
   the archive's file name. **Ruled:** `artifact` is `archive`.
7. The head pipeline is the merge request's `head_pipeline` only. A merge request whose head has
   pipelines for both the branch and the merge request has one of them as its head pipeline; the
   other is not read. **Ruled:** the head pipeline only.
8. A comment by its author (section 3) as the report. **Ruled:** not read on GitLab; the report is
   a file, standard input, or the merge request's description.
