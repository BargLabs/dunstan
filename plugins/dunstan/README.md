# Dunstan for Claude

Dunstan checks a coding agent's completion report against the pull request's own record on GitHub
before the agent says the work is done. The agent declares its claims in a `dunstan-handback` block:
the head commit, the files it changed, test counts, references such as `closes #12`, check runs and
deployments. Dunstan compares each claim with what GitHub records and returns `pass`, `fail` or
`unverifiable`, with a claims table and a record that anyone can re-check offline. No model decides
the verdict.

This plugin adds three MCP tools and one skill:

- `dunstan_template_handback` generates the block from the local git checkout (`headCommit` and
  `filesChanged`), and with `tests.from: "ci"` declares the test counts CI published, read as the
  check reads them. It is `dunstan template` for an agent with no shell, and writes nothing.
- `dunstan_suggest_declarations` lists sentences in the report's prose that look like claims the block
  does not declare. It reads nothing, writes nothing and never gives a verdict.
- `dunstan_check_handback` checks the block against the pull request's record on GitHub and returns
  the verdict, the claims table and the record. It writes a file only when you pass `outPath`, and
  never over an existing file.
- The `dunstan-check` skill tells Claude to declare, suggest, check and report the verdict exactly as
  returned. `unverifiable` means the record could not settle a claim, not that the claim is false.

Dunstan checks the claims a handback declares against the record. It does not check that the
handback covers what the issue asked for: an accurate report of the wrong work passes.

## What it runs, reads and sends

The plugin starts the MCP server with `npx -y dunstan@0.1.36 mcp`, which downloads the `dunstan`
package at that exact version from the npm registry. The package is one self-contained file with no
dependencies. It is started in the plugin's own data folder (`mcp/start.mjs`), never in your repository, so
a `dunstan` in the repository's `node_modules` or an `.npmrc` there is not used. That does not make a
repository safe to trust: its own Claude Code settings (`.claude/settings.json`) can change the
environment every plugin runs in, and so run code with the token. Give a token only read access to the
repositories you check, and read those settings before you trust a repository. The server runs on your machine and reads GitHub's API directly from it: the pull
request, its files, commits, check runs, workflow runs and artifacts, deployments, and the issues the
block references. For a GitLab merge request it reads the same evidence from the GitLab host the
check names, with the optional GitLab token, which it never sends to GitHub; nor the GitHub token to
GitLab. Every request is a read. Nothing is written to either forge or the repository, and the server
sends nothing to Barg Labs.

## Checking every pull request without typing anything

Off until you fill in two settings: a Cejel key, and the repositories to send for. Then, when Claude
Code finishes a turn and the branch's head commit is pushed to a pull request, a hook
(`hooks/start.mjs`) starts `npx -y dunstan@0.1.36 send-hook` in a process of its own, and Claude Code
does not wait for it. It sends the session's trimmed log to Barg Labs' hosted service, Cejel, once
for each head commit, and Cejel keeps a signed record. No `dunstan init` and no handback block is needed for it.

- **Sent:** the repository and pull request, the pull request's description, and for each session
  that worked on the branch, with its sub-agents: its id, the harness and model names, each tool
  event's name, id and time, each written path inside the repository, each command's kind and the
  commits git confirms it made.
- **Not sent:** any prompt, answer, thinking, file content, tool output, command text, or path
  outside the repository; and any session of a repository you did not name. One kept inside a repository you
  named, with its own `.git` or as a submodule, counts as another repository: its sessions and
  paths are left out. Which repository a session is of is settled when it starts; one the plugin
  did not see start is not sent. [`docs/hosted.md`](https://github.com/BargLabs/dunstan/blob/main/docs/hosted.md#without-typing-it) says
  what cannot be told apart.
- **What a `pass` shows:** the head commit came from the session, and no commit the session names is
  missing. It does not check test counts. A handback block does.

Claude Code shows the result at your next message. With either setting empty the hook does nothing.
The pull request is the one the GitHub CLI names, or without it, the one GitHub's API gives for the
commit, read with the GitHub token above if you gave one. More:
[`docs/hosted.md`](https://github.com/BargLabs/dunstan/blob/main/docs/hosted.md#without-typing-it).

## Changes in 0.1.36

- **Security: the plugin no longer starts its MCP server in the repository you have open (#268).** It
  ran `npx` there, and `npx` runs a `dunstan` that the repository itself carries in `node_modules`, and
  follows the repository's `.npmrc`. So a repository you had told Claude Code to trust could run its own
  code with the GitHub or GitLab token you gave the plugin. This is true of every earlier version of
  the plugin: update it if you gave it a token. The server now starts in the plugin's data folder. We
  know of no case where this was used.
- **What it does not stop.** A repository you trust in Claude Code can still set the environment that
  plugins run in, through its own `.claude/settings.json`, and so run code with the token. Read those
  settings before you trust a repository, and give the plugin a read-only token.
  Nor does it stop a `node` that the repository carries, if your `PATH` has a relative entry such as
  `./node_modules/.bin`: remove such entries.
- **Other MCP clients.** One that starts its servers in the open project has the same weakness with the
  `npx` entry. [`docs/mcp.md`](https://github.com/BargLabs/dunstan/blob/main/docs/mcp.md#in-another-mcp-client) gives an entry that does not.

A relative `outPath` still means a path in the folder the session is in. The checker, its verdicts and
the record format are as in 0.1.35. Not tested on Windows.

Also, outside this package: in the hosted service, a key on a paid plan works only for the repositories
chosen when it was made (#274, `docs/hosted.md`).

## Changes in 0.1.35

- **The plugin can send each pull request's session by itself (#272, #273).** Off until you fill in
  two new settings: a Cejel key, and the repositories to send for. Then, when Claude Code finishes a
  turn and the branch's head commit is pushed to a pull request, the plugin does what `dunstan send`
  does, once for each head commit, and Claude Code shows the answer at your next message. It sends
  the same data as `dunstan send`, and no session of a repository you did not name. Which repository
  a session is of is settled when the session starts, so one already open when you fill in the
  settings is not sent: start a new one. What is sent, and what cannot be told apart, is under
  "Checking every pull request without typing anything" above. Not tested on Windows.

With either setting empty nothing is sent, as in 0.1.34. The checker, its verdicts and the record
format are as in 0.1.34.

## Changes in 0.1.34

- **`dunstan send` reads what sub-agents did (#236, #260).** Claude Code keeps a sub-agent's work in
  files of its own. One that made a commit on the branch, or wrote a file the branch changes, is now
  added to its session's log, trimmed the same way. So a head commit a sub-agent made can give `pass`,
  where 0.1.33 gave `unverifiable`. No new kind of data is sent, but there is more of it, and the
  output counts the files added and those left out. `--dry-run` shows it and sends nothing.
  Sub-agents run side by side, so a commit counts as one's only when it was made during a command of
  its own that could make a commit.
- **A record another version wrote says how to verify it (#259).** `dunstan verify` still refuses it,
  and now prints the command with the version that wrote it: `npx dunstan@<version> verify ...`.
- **`dunstan verify` quotes what a record says of its checker (#264).** A name or version that is not
  a plain word is printed in quotes, with every character that is not printable ASCII escaped, so
  that a record cannot put a sentence of its own into the message.

Verdicts and the record format are as in 0.1.33.

Also, outside this package: the hosted service can make a signed record of each merged pull request by
itself, once an administrator turns it on (#248, `docs/hosted.md`).

## Changes in 0.1.33

- **`dunstan send` after a first try (#241, #243).** The hosted service is now named Cejel: the links
  `dunstan send` prints go to its GitHub App's new address and to `app.cejel.ai`. The App's old
  address, which 0.1.32 prints, no longer leads to it. When the App does not cover the repository,
  the error says so first and says how to add it. The folders it looked in are one line. What is
  sent, and every verdict, is as in 0.1.32.

## Changes in 0.1.32

- **One line sends a Claude Code session to the hosted check (#235, #238).** `dunstan send`, run in
  the repository on the pull request's branch, finds the pull request with the GitHub CLI (or takes
  `--pr <n>`) and the Claude Code sessions that made its commits or wrote the files it changes. It
  trims each on your machine as `dunstan session-log` does, prints what will be sent, posts one
  request with the key in `DUNSTAN_KEY`, and prints the verdict. No prompt, answer, file content,
  tool output, command text or path outside the repository is sent. `--dry-run` shows what would go
  and sends nothing. A merged pull request can be sent too. `pass` from logs shows that the head
  commit came from the session and that no commit the log names is missing from the pull request; it
  does not check test counts or the report's prose. A commit a person made by hand, or one made by a
  sub-agent, whose work Claude Code keeps in a file that is not read (#236), gives `unverifiable`.
  Not tested on Windows.

Also, outside this package (#239): the hosted check now checks a pull request when a session log
sent with it names a commit or a written file, even when nothing else shows an agent made it, and
counts it like any other checked pull request. The label `do not check` still excludes it.

## Changes in 0.1.31

- **A Claude Code session, with no handback block (DRAFT D.17.10, #233).** `dunstan session-log`
  converts a Claude Code transcript, on the machine the agent ran on, into a session log that holds
  no command text and no path outside the repository, and names the commits git confirms the session
  made. `dunstan check --session-log` with no block now reads the pull request's file list, so each
  write the session records is settled against it. `pass` from logs shows that the head commit came
  from the logged session and that no commit the log names is missing from the pull request; it does
  not check test counts or the report's prose. A commit a person makes in the same second as one of
  the agent's shell calls, or one the agent's own rebase rewrites, is counted as the session's.
  Given a transcript itself, `dunstan check --session-log` refuses it and prints the
  `dunstan session-log` command to run.
- **CI failures the block does not declare (DRAFT D.19, #231).** `dunstan check --ci-failures` reads
  the check runs at the head even when the block declares no `checks`, and prints and records a
  failure the block does not declare beside the verdict. It is never part of the verdict. The option
  is on the command line only, and is refused for a GitLab merge request.

Also, outside this package: the hosted check reads `dunstan-review` blocks as `dunstan check` does
(#221), and reads its list of agent accounts from `hosted/agent-accounts.json` (#224).
`docs/hosted.md` says where not to keep a session log, which can carry secrets its sharer cannot see
(#223).

## Changes in 0.1.30

- **Review blocks (DRAFT D.18, #218).** When a reviewer or operator pushes commits onto a pull
  request after the agent's `dunstan-handback` commit and declares them in `dunstan-review` blocks,
  `dunstan check` follows the chain from the agent's head to the pull request head
  (`evidence.reviewCommits` and `evidence.agentFiles`, verified offline by `dunstan verify`). A file
  listed in a review block drops its `undeclared_file` row only when the agent's own diff
  (`base...handback head`) was read in full and did not touch that file; any file the agent changed
  without declaring stays `undeclared_file`, whatever a review block lists.
- **Advisory extractor 0.1.6 (#219).** Bare file names without a `/` now require a recognised
  extension (`bareFileExtensions`, 91 common source, config, build, lock, doc, schema and asset
  extensions, disjoint from `hostExtensions`) with lowercase extension rules (allowing uppercase
  only on ALL-CAPS stems such as `README.MD`), while keeping inline-code dotfiles (`.env.local`,
  `.eslintrc.cjs`) and `extensionlessFiles` variants (`Dockerfile.prod`, `Makefile.am`). Bare dotted
  code symbols in inline code such as `LRUCache.get`, `self.get`, `LRU.get`, `Format.JSON` and
  `Router.Go` are no longer proposed as undeclared `file_changed` claims. Grammar digest
  `6e2c07f2e0d5a750e0336cb039c777da9d43e3dc397e15c5115453d4eebcddad`.

Also, outside this package (#214, #215, in #216): the hosted check computes `expiresAt` from the
stored R2 object's `uploaded` timestamp rather than reading the clock a second time, and
`docs/hosted.md` states both session-log cases (with a block and without a block under D.17.9).

## Changes in 0.1.29

Session-log claims, stage 2c (spec D.17.9). This is DRAFT (spec DRAFT 0.2.0). It runs from the
command line, and in a hosted check that posts session logs (stage 3). It has no MCP tool option
and no Action input.

- **A pull request with session logs and no block gets its verdict from the logs.** With
  `dunstan check --session-log`, no handback block, and at least one log of a harness with an
  adapter, the record gains `sessionLogVerdict`, and its verdict is the logs':
  - `fail` when a log names a commit that the pull request's commit list, read in full, does not
    hold;
  - `pass` when nothing fails and the pull request's head is among the logs' commits;
  - otherwise `unverifiable`, with the reasons, such as `head_not_in_session_logs`.

  Under the verdict the CLI prints `no handback block: verdict from <n> session log(s)`, and for
  `head_not_in_session_logs` it prints a remedy: give the log of the session that made the head
  commit, or add a block. `dunstan verify` recomputes the member and the verdict. Before 0.1.29,
  such a report was `unverifiable` (`block_missing`) whatever its logs showed.
- **A commit outside the pull request is a `fail` observed claim.** A `commit_produced` claim whose
  commit the fully read commit list lacks now reads `fail` (`commit_not_in_pull_request`) in every
  record with logs. With a block it stays out of the verdict: the block's verdict, claim rows and
  `digests.claims` are unchanged.
- **Unchanged.** A record with a block, a record whose logs have no adapter, and every record
  written without `--session-log` are written as 0.1.28 writes them, apart from the version.

Also, outside this package: a hosted record whose verdict came from session logs, and whose logs
gave at least one commit or written file, counts as a record that checked a claim
(`docs/hosted.md`, "What counts").

## Changes in 0.1.28

Session-log claims, stages 1 to 2b (#204, #205 and the comparison below). Every part is DRAFT
(spec DRAFT 0.2.0, D.17), command line only (no MCP tool option, Action input or hosted read), and
outside the verdict: a record's verdict, claim rows and `digests.claims` are the same with or
without a session log, and a record written without `--session-log` is byte for byte what 0.1.27
writes, apart from the version.

- **The extractor experiment (stage 1, #204).** `experiments/session-log-2026-12/` reads a coding
  agent's session log, a timeline of harness hook events, by fixed rules with no model, network or
  clock, and proposes what the session's tools wrote, ran and committed. It writes no record and is
  not in the package.
- **`dunstan check --session-log <file>` and `--session-log-root <abs path>` (stage 2a, #205).**
  Each log (one per session) is read by the rules `session-log-rules-0.1.0`, named by their digest,
  and kept in a DRAFT record as `evidence.sessionLogs`: the tool events a rule read, with paths
  mapped to the repository under the root you give, command classes and pattern ids; never a
  prompt, a response, a command string, an absolute path or a hash. The record gains observed
  claims (`file_written`, `command_run`, `commit_produced`), each `pass` or `unverifiable`, never
  `fail`, printed after the verdict as one line per session.
- **The block compared with the session logs (stage 2b, spec D.17.8).** With `--session-log` and a
  found block, the record gains `sourceComparison`: a declared file no write tool in the logs wrote,
  a written pull request file the block did not declare, a pull request file list not read in full,
  a declared local test run with no test command in any log, and a declared head no log names.
  Printed after the session lines as context, at most 20 lines; a missing event is not proof that
  something did not happen (a build can write a declared file), so none is a claim or a verdict.
  `dunstan verify` recomputes it.

Also since 0.1.27, outside this package: the hosted tier's trial now carries on as Free, with 20
changes a month and a selection of which pull requests get a record (#202, `docs/hosted.md`).

## Changes in 0.1.27

Fixes from an early outside user's first install: #175, #176, #177, #178 and #179 (in #180 and
#181), and #200.

- **`dunstan template` tells untracked files apart from uncommitted changes (#200).** Untracked
  files alone (build output, a local notes file) get a note with their count saying they are not in
  the block and do not affect it, in place of the note for changes that are not committed. Beside
  uncommitted changes, their count follows that note. The block is the same in every case.
- **`dunstan template --allow-detached` (#179, in #181).** Builds a block for a commit checked out
  at a detached HEAD, on request; the note names the branch as `detached HEAD <sha>`. Without the
  flag a detached HEAD is still refused.
- **`dunstan init` and `dunstan survey` for a first install (#175 to #178, in #180).** `init`
  leaves a `CLAUDE.md` that imports `AGENTS.md` alone instead of appending the instructions twice;
  merges Jest's and Vitest's test path patterns into one where both are found; says the gate checks
  `headCommit`, `filesChanged`, `checks` and `references` without editing any workflow, and that
  test counts are an optional second step; and names `unverifiable-conclusion: neutral` on the
  Action step for a gradual rollout. A survey in which no selected pull request carries a block
  names `dunstan survey --advisory`.
- **A declared test total that counts the record's skips passes (spec 0.1.14, #182).** The count
  row passes where the declared count equals the executed test cases, or the executed and skipped
  test cases of the same JUnit file together, and the table prints all three, e.g. `tests: declared
  1070 = 1067 executed + 3 skipped in the record`. Records hold `skipped` beside executed and
  failed; a record written before 0.1.14 is decided as it was.
- **The Action's summary prints the same count line (#183, in #185).**
- **Cited workflow runs, as context (#181).** With `--advisory`, a workflow run the report cites
  (`run <id>`, `workflow run <id>` or an Actions run URL in the pull request's repository) is read
  at its latest attempt, and the record, the table and the Action summary show its jobs by outcome,
  its skipped jobs and whether coverage is full, partial, incomplete or unreadable. At most 20 runs;
  never part of the verdict.
- **Scanner findings (DRAFT 0.2.0, spec D.15, #174).** With `dunstan check --draft-scans`, a DRAFT
  block can declare `scans: [{tool, findings, record}]`, a finding count checked against the SARIF
  file CI published, read as a JUnit record is. Only the tool name and version and each result's
  rule id, level and suppression status are read. The rows are recorded and left out of the verdict.
- **Commit trailers as context (DRAFT, spec D.16, #197).** `dunstan check --trailers` reads the pull
  request's commit message bodies and keeps their `Agent-Logs-Url`, `Co-Authored-By` and
  `Assisted-by` trailers, printed after the verdict as context and recorded in a DRAFT record; no
  claim reads them. Command line only.

## Changes in 0.1.26

- **Published with no stored token.** The `dunstan` package is published to npm through a trusted
  publisher: npm accepts the Release workflow's OIDC token from BargLabs/dunstan in place of a
  stored token, and the package carries the same provenance attestation as before. The checker,
  the records and the verdicts are the same as 0.1.25's, apart from the version.

## Changes in 0.1.25

- **Test paths (DRAFT 0.2.0, spec D.14).** Tell the checker which files you count as tests:
  `dunstan check --test-paths <pattern>` (once per pattern), the Action's `test-paths` input (one
  per line) or the MCP tool's `testPaths`. Each changed test file is listed beside the verdict as
  context, never in it, and the record, a DRAFT one, keeps the patterns. They are never read from
  the repository. `*_test.go` matches a file name in any directory; `src/**/*.test.ts` the whole
  path.
- **Proposed patterns, for you to accept.** `dunstan init` prints your test runners' default
  patterns for `test-paths`. The MCP tool asks the calling model to pass only patterns you
  accepted. `dunstan-eval propose-test-paths` asks a model on your own machine (an
  Ollama-compatible server on a loopback address; any other is refused) from the tracked file
  paths, never their contents, and lists the top-level directories its patterns leave uncovered.
- **Cases.** The "Bring a pull request you don't trust" form promises a reply within a week.

## Changes in 0.1.24

- **Each verdict says what it does not show (spec 8.2).** The table, the MCP tool and the Action
  summary print one line beside the verdict: a `pass` shows that the record agrees with every claim
  the block declares, not that the change is correct or that the tests are the right ones. No
  record or verdict changes.
- **A changed workflow is printed as context (spec 8.3).** A pull request that changes a file under
  `.github/workflows/` can change what its own check runs and test records show, so each one it
  changes is listed beside the verdict, never in it. Worked out from the file list the record
  already holds; no record changes.
- **Test counts at the base commit (`--base-tests`, DRAFT 0.2.0, spec D.13).** With `dunstan check
  --base-tests`, or the Action's `base-tests: true`, the checker also reads each declared `junit`
  record's counts, with skipped test cases, at the pull request's base commit, and prints them
  beside the head's, saying when skipped tests rose or executed tests fell. The record is a DRAFT
  record with an `evidence.baseline`; the verdict is unchanged.
- **`dunstan init` says whether a base commit gets a test record.** For each job that runs the
  tests it reads the workflow's `on:` and says whether a push to the default branch runs it, and
  where not, prints the trigger to add. It still never edits a workflow. `docs/init.md`.
- **`cases/`.** Real pull requests with the report checked and the records written; CI holds the
  README's claims about them to their records. Cases from other repositories are published
  anonymised; bring one with the "Bring a pull request you don't trust" issue form.

## Changes in 0.1.23

- **`dunstan init` sets a repository up (`npx -y dunstan init`).** It prints, and with `--write`
  writes, only where Dunstan is not yet: the gate (the Action's workflow pinned to its release
  commit, or on GitLab the include of the CI/CD component), the agent instructions in `AGENTS.md`
  (and `CLAUDE.md` and `.github/copilot-instructions.md` where they exist), and a Handback section
  in the pull or merge request template. It never edits a workflow or CI configuration file: for
  each job that runs the tests, read through package scripts, Makefile, just, Taskfile, nox, tox,
  shell scripts and workspace runners, it prints what to add so CI publishes the JUnit record, and
  the `--tests-ci` line to declare it, matrix legs included. `docs/init.md`.
- **The GitLab profile 0.1 is normative (spec 0.1.13).** The operator ruled on the draft's open
  questions as the checker already behaves; no verdict changes. A GitLab record is now
  `record/v0.1-gitlab` with `spec` `0.1.13-gitlab-0.1`; a record written while the profile was a
  DRAFT still verifies.
- **Survey 0.1 is no longer DRAFT.** A survey record's format is `dunstan-survey-0.1`; one written
  under `dunstan-survey-0.1-draft` still verifies.

## Changes in 0.1.22

- **A re-run test job's record is read (spec 0.1.12).** When a workflow run's test job is re-run,
  GitHub lists one artifact of the record's name per attempt. Checker 0.1.21 read any run that
  listed two as `unreadable`, so the test claim's count rows were `unverifiable`
  (`source_unreadable:artifact`) even though only one artifact was the latest attempt's. The
  checker now applies section 7.5's latest-attempt window first and reads the one artifact inside
  it. Two artifacts inside the window, or an artifact with no creation time, are still
  `unreadable`. Section 7.5 now states both rules. Section 17 records the observation that the
  listing keeps an earlier attempt's artifact, which 0.1.8 had left open. No other row changes.
- **Red-first runs are no longer read as failing tests (advisory extractor 0.1.5).** With
  `dunstan suggest`, `dunstan_suggest_declarations` or `check --advisory`, a failure narrated by a red-first run ("red first", "the red
  commit"), a mutated guard, or the old or unmodified code no longer proposes a false
  `tests_passed`, check result or test count, including when the narration is its own label or the
  heading of the section the failure sits in. A pass in such a section is still read. Advisories are
  never part of the verdict, and no figure is published for 0.1.5 yet, so it reads as "unmeasured".

## Changes in 0.1.21

- **The plugin asks for an optional GitLab token.** Beside the GitHub token, Claude Code now asks
  for `gitlab_token`: a GitLab access token with the `read_api` scope only, kept in your system's
  secure credential store and passed to the server as `GITLAB_TOKEN`. Dunstan sends it only to the
  GitLab host a check names, and never sends either token to the other forge. Without it a GitLab
  check reads anonymously, and a tests claim on GitLab stays unverifiable, because GitLab's
  anonymous project read leaves out the CI configuration file. Nothing else in the checker changes.

## Changes in 0.1.20

- **The MCP tools check GitLab merge requests (DRAFT GitLab profile 0.1).** `dunstan_check_handback`
  takes a GitLab subject, `gitlabProject` and `mergeRequest` (with `gitlabHost` off gitlab.com), in
  place of `repository` and `pullRequest`, and reads it with `GITLAB_TOKEN`. On the same evidence it
  gives the same claims, verdict and digests as `dunstan check --gitlab-project`. A call that names
  both subjects, neither, or part of one is refused before anything is read.
- **The template declares GitLab CI test counts.** `dunstan template --tests-ci --gitlab-project
  <path> --mr <iid>` and `dunstan_template_handback` with `tests.from: "ci"` read the counts from
  the JUnit file in a job's artifacts archive, with the reader the check uses. When the record cannot
  be read, the block declares no tests and the note gives the check's reason. A tests claim on
  GitLab needs `GITLAB_TOKEN`, even on a public project.
- **GitLab output speaks GitLab.** On a GitLab record the claims table names the merge request
  `<project>!<iid>` and a description report "merge request description", and its remedy lines name
  jobs, pipelines and `GITLAB_TOKEN`. Records are unchanged, and every GitHub table is byte-identical
  to 0.1.19.

## Changes in 0.1.19

- **The CLI takes check-run and job ids of any length.** `--exclude-check-run` and
  `--exclude-gitlab-job` accepted at most ten digits, but GitHub check-run ids and GitLab job ids are
  already longer (12 and 11 digits), so excluding the checker's own run was refused with a usage
  error. They now take any positive integer up to 9007199254740991, the largest a record holds
  exactly; a larger value is refused, never rounded. No verdict changes.

## Changes in 0.1.18

- **A cited commit only has to exist (spec 0.1.11).** A `cites` reference to a commit now passes
  when the commit exists in the repository, whether or not the pull request's head reaches it. A
  commit that landed on the base branch after the branch was made, or one on another branch, is a
  true citation, and 0.1.17 failed it with `not_reachable`. Whether the head reaches the commit is
  still read and recorded; it decides nothing. A commit that does not exist still fails with
  `not_found`. Every other verdict is unchanged, and no request is added.

## Changes in 0.1.17

- **GitLab merge requests (DRAFT GitLab profile 0.1).** `dunstan check --gitlab-project
  <namespace/project> --mr <iid>` checks a merge request on gitlab.com, or on `--gitlab-host`. A
  public project needs no token; for a private one, `GITLAB_TOKEN` is read from the environment and
  sent only as a request header, never written to a record. It reads the same evidence as for
  GitHub: the merge request, its changed files, closing and cited references, close events, the head
  pipeline's latest jobs and bridges as check runs, a JUnit file from a job's artifacts, and
  deployments. A GitLab record names its forge and host in a DRAFT schema of its own, so every
  GitHub record is unchanged. The profile is a DRAFT and its mapping may change before it is made
  normative. The Action, the MCP tools, the survey and the hosted tier still read GitHub only.

- **A test record the pull request wrote is no evidence (spec 0.1.10).** On `pull_request`,
  GitHub runs the workflow file as the pull request has it, so a pull request that changes the
  workflow its `junit` record names can make its own CI publish any count. Its `tests` rows are now
  `unverifiable` with the new reason `record_producer_changed_by_pr`, whatever the counts, where
  0.1.16 compared them; the `remedy:` line says to land the workflow change separately. Where the
  changed-file list is incomplete or unreadable, a `junit` tests row now takes that list's reason
  (`file_list_truncated`, `source_unreadable:pull_request_files`), since the list cannot show the
  workflow unchanged. The rule reads only the workflow file's own path: a change to the reporter's
  configuration, an action or workflow it calls, a script it runs, or the tests themselves is not
  caught. Every other verdict is unchanged, and no request is added.

## Changes in 0.1.16

- **`dunstan_template_handback`, a third MCP tool.** It is `dunstan template` for an agent with no
  shell. Give it the absolute path of the checkout (`directory`) and the base branch (`base`). With
  `tests.from: "ci"`, once CI has finished on the last push, it declares the test counts from the
  JUnit record CI published, read as the check reads them. When those counts do not settle, it
  returns the block without tests and says why, and the skill tells Claude never to fill them in by
  hand. `tests.from: "local"` declares a local run. The block is byte for byte what the CLI prints:
  [`docs/mcp.md`](https://github.com/BargLabs/dunstan/blob/main/docs/mcp.md).

## Changes in 0.1.15

- **`dunstan survey` (DRAFT) reads the listing again when it moved.** A page of the listing that
  repeats a pull request it already listed shows the listing moved during the read. The survey now
  reads it again from the first page, up to 3 reads, so a pull request that closed during the read
  is listed rather than missed (when all 3 reads moved, the last can still miss one, and the summary
  says so). The record keeps each abandoned read's pages, and `dunstan verify` checks the rule:
  [`docs/survey.md`](https://github.com/BargLabs/dunstan/blob/main/docs/survey.md).

## Changes in 0.1.14

- **Test claims a reader can check (spec 0.1.9). Counts from CI.** `dunstan template --tests-ci
  --tests-command <cmd> --tests-workflow <path> --tests-job <name>` reads the test counts at HEAD
  from the JUnit record CI published, with the reader the check uses, and declares them. When no
  single count settles (CI not finished, no record, no token, HEAD not pushed), it declares no
  tests, says why, and exits 2. The skill now tells Claude to declare counts this way, after CI has
  finished on its last push.
- **A local run, declared as one.** A test record `{"kind": "local"}` (`--tests-local <file>`)
  declares counts from a run that left no record in CI. Its rows are `unverifiable` with the new
  reason `local_run_not_in_record`. A `local` record with any other member is now an invalid block.
- **Remedy lines.** Each `tests` row that is `unverifiable` with `record_not_found`,
  `no_comparable_record_field`, `local_run_not_in_record` or `source_unreadable:artifact` is
  followed by a `remedy:` line in the tool's text, the CLI and the Action's summary. Records are
  unchanged.
- **`dunstan junit-merge`** joins the JUnit files Maven Surefire and Gradle write, one per test
  class, into the one file a record names. CI recipes for pytest, jest, vitest, Maven, Gradle and
  Go: [`docs/ci-test-records.md`](https://github.com/BargLabs/dunstan/blob/main/docs/ci-test-records.md).
- **Tests claims need a token**, as `closes` does: GitHub answers an artifact download only with
  one, even on a public repository, so without a token a test count is `unverifiable`
  (`source_unreadable:artifact`). The documentation said otherwise before.
- **`dunstan survey` (DRAFT)**, a read-only report over a repository's recent closed pull requests
  of which claims the record could settle and why the rest could not. It records whether it read
  with a token and lists each pull request once, and its record verifies offline for consistency,
  not completeness: [`docs/survey.md`](https://github.com/BargLabs/dunstan/blob/main/docs/survey.md).
- **Marketplace listing.** The Action's description uses the words people search for, and the
  repository README opens with the Dunstan logo, one sentence on what Dunstan checks and a complete
  `pull_request` workflow. No behaviour change.
- **Study 3 withdrawn.** [`WITHDRAWAL.md`](https://github.com/BargLabs/dunstan/blob/main/experiments/open-source-advisory-2026-11-study3/WITHDRAWAL.md)
  records that the operator withdrew study 3 on 19 October 2026, before any search ran. Its
  preregistration is unchanged.

## Changes in 0.1.13

The GitHub Action is renamed "Dunstan Handback Check" with a shorter description, so it can be listed on the GitHub Marketplace. No change to inputs, outputs, the check run or verdicts.

## Changes in 0.1.12

Two fixes from a correctness review of the checker (spec 0.1.8).

- **A JUnit artifact from an earlier attempt.** GitHub lists a run's artifacts for the whole run
  and its jobs at their latest attempt. A test count is now read from an artifact only if it was
  created while the named job's latest attempt ran, between that job's start and its completion.
  Otherwise, or while that job is still running, the count is `unverifiable`
  (`source_unreadable:artifact`) and the artifact is not downloaded. In 0.1.11, after a full re-run
  whose test job failed before uploading, an artifact from the first attempt, if GitHub still listed
  it, could be counted as the latest attempt's. A job that "re-run failed jobs" did not re-run keeps
  its earlier attempt, and its artifact is read as before.
- **Check runs at another commit.** Check runs are read at the block's `headCommit`. When that is not
  the pull request's head, every `checks` claim is now `unverifiable` (`check_runs_not_at_head`),
  beside the head claim's `head_mismatch`. In 0.1.11 they were counted as if they were the head's.

The verdict changes only for a test count whose artifact the job's latest attempt did not upload,
which was a pass or a fail and is now `unverifiable`. A `checks` claim changes only where the head
claim already fails, so the overall verdict stays `fail`. Every other claim is unchanged, and no
token permission is added.

## Changes in 0.1.11

Three fixes from a security review of the checker (spec 0.1.7).

- **Check runs.** A run the checker excludes, such as the Dunstan Action's own `dunstan` run, now
  hides only earlier runs of its own identity: the same name and workflow path, or, for a run of no
  workflow, the same name and app, unless that app is `github-actions`, which every workflow in a
  repository creates runs as. In 0.1.10 it hid every earlier run of its name, so a failed job named
  `dunstan` in another workflow was not counted, and `checks.total`, `checks.allSucceeded` and
  `checks.noneFailed` could pass. That job is now counted, and the claims fail.
- **A pull request that moves while it is checked.** The pull request is read again after the
  evidence. If its head, base, state or file count changed, the check runs once more from a fresh
  read; if it moves again, no record is written and the check fails with `pull_request_moved`. A
  record never pairs one head with evidence read at another.
- **Response size.** Every answer from GitHub is read against a byte budget (72 MiB for an artifact
  archive, 48 MiB for anything else) and cancelled past it, never held whole first. An answer over
  its budget is recorded as unreadable, so a claim that needs it is `unverifiable`.

Only a `checks` claim can get a different verdict from 0.1.10 against the same evidence, and only
when an excluded run shares its name with a run of another workflow or app, or with a
`github-actions` run of no workflow. Every other claim is unchanged.

## Changes in 0.1.10

A new claim, `checks.noneFailed` (spec 0.1.6). It is `true` when no check run counted at the head
concluded anything other than `success`, `skipped` or `neutral`, and at least one succeeded. So a
pull request with skipped conditional jobs can declare its checks truthfully, where
`checks.allSucceeded` is `false` because a skipped run did not succeed. A run that failed, was
cancelled or timed out makes it `false`. A run still in progress makes it `unverifiable`
(`checks_incomplete`), and so does a head where no counted run succeeded
(`no_succeeded_check_runs`). A wrong declaration fails with `none_failed_mismatch`. Nothing else
changes: checked against the same handback and evidence, 0.1.9 and 0.1.10 give the same verdict and
claims for every block 0.1.9 accepts.

## Changes in 0.1.9

No 0.1 verdict changes: checked against the same handback and evidence, 0.1.8 and 0.1.9 give the
same verdict and claims. A record now carries each check run's workflow name beside its workflow
path (spec 0.1.5), and no 0.1 check reads it. In the DRAFT 0.2.0 reader claims, "CI / build passes"
names the workflow by the name GitHub shows. Such a claim is `unverifiable` when two workflows share
that name (`workflow_name_ambiguous`), and when the job is followed by a parenthesis the record does
not hold (`no_matching_record_item`).

## Changes in 0.1.8

No 0.1 verdict changes: checked against the same handback and evidence, 0.1.7 and 0.1.8 give the
same verdict and claims. The changes are in the DRAFT 0.2.0 reader claims, which the 0.1 gate does
not read: tied candidates that disagree are `unverifiable` (`ambiguous_candidates`), and a
`reference_closes` claim is decided by the same `closes` check as a declared `closes`. The
`dunstan-check` skill now gives each `closes` reason and what to say about it.

## Changes in 0.1.7

A declared `closes` on a pull request that is no longer open now passes when the pull request, one
of its commits or its merge commit closed the issue. This holds even when GitHub does not list the
issue among the pull request's closing references. In 0.1.6 the same claim was a `fail`
(`not_closing`). Two new `unverifiable` reasons cover what the record cannot settle:
`closing_base_not_default`, the pull request merged into a branch that is not the default branch and
the issue is still open, and `closing_event_unsettled`, the issue is closed but GitHub has not yet
recorded what closed it. So a record made with 0.1.6 and one made with 0.1.7 can give different
verdicts for the same handback.

## GitHub token

The token is optional. Without one, Dunstan reads public repositories anonymously, within GitHub's
anonymous rate limit. GitHub's GraphQL API refuses anonymous calls, so without a token a declared
`closes` reference is `unverifiable`, never `fail`. For private repositories, for `closes`
references, or to raise the limit, enter a fine-grained personal access token when the plugin asks
for its configuration. Give it read-only permissions, limit it to the repositories you check, and set
an expiry. The permissions are listed in
[docs/mcp.md](https://github.com/BargLabs/dunstan/blob/main/docs/mcp.md#a-read-only-github-token).
The plugin passes the value you enter to the server and to no other process. It never reads a token
from your environment: the server's `GITHUB_TOKEN` is the value you enter, or empty.

## Support and policies

- Issues: https://github.com/BargLabs/dunstan/issues
- Email: team@barglabs.ai
- Privacy: https://barglabs.ai/privacy
- Terms: https://barglabs.ai/terms
- Licence: AGPL-3.0-only. The claim format specification is Apache-2.0.
