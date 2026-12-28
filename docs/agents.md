# Declare before done

To check a pull request from the Claude Code session that made it, with no block at all, run this in
the repository once the pull request is open and pushed:

```sh
DUNSTAN_KEY=... npx -y dunstan send
```

Or let the Claude Code plugin run it for you after each push
([`hosted.md`](hosted.md#without-typing-it)).

It trims each session on your machine and sends no prompt, answer, file content, tool output,
command text or path outside the repository; `dunstan send --dry-run` shows exactly what would go
and sends nothing. See [Check a pull request from your agent's log](#check-a-pull-request-from-your-agents-log).
The rest of this page is the longer way, which the verdict can hold to more: a declared block.

Dunstan checks what a handback block declares, exactly, against the repository's record. It does
not check prose. A claim made only in a sentence ("all tests pass", "also fixed docs/usage.md") is
never held to the record.

Checking a declared claim is the easy part. Finding the claims in prose is where readers fail: a
hosted model judge clears far fewer false reports once it is handed the right paragraph, and
Dunstan's own extractor missed the planted false claims it was tested on. Both fail at the reading,
not at the checking. The agent that wrote the report is the best reader of it, and it is still there
before handback. So the loop below makes the block nearly free to
write, then asks the author about the prose the block does not cover.

## The instruction block

Copy this into `AGENTS.md`, `CLAUDE.md` or `.github/copilot-instructions.md`, or run
`npx -y dunstan init --write`, which adds it to `AGENTS.md` and to those of the others that exist
([`init.md`](init.md)):

```markdown
## Before you report a task done

1. Commit and push your last change. Then run `dunstan template` and paste the
   `dunstan-handback` block it prints into your report. It fills `headCommit` and `filesChanged`
   from git; do not edit them by hand. If the pull request does not merge into the remote's
   default branch, add `--base <branch>`.
2. Add your test and reference claims to the block:
   - tests: declare test counts from the CI JUnit record, not from a local run. After CI has
     finished on your last push, run `dunstan template --tests-ci --tests-command <cmd>
     --tests-workflow <workflow file> --tests-job <job name>`: it reads the counts the gate will
     read (on GitLab, add `--gitlab-project <full path> --mr <iid>`; `--tests-workflow` is then
     optional). If it declares no tests, its note says why; do not fill the counts in yourself. If only a
     local run exists, declare it with `--tests-local <your JUnit XML file> --tests-command <cmd>`,
     and say in the report that CI publishes no test record. Never state a count in prose that the
     block does not declare;
   - references: each issue the pull request closes (`"relation": "closes"`) or cites
     (`"relation": "cites"`).
3. Run `dunstan suggest --report-file <your report>`. For each claim it lists, either declare it in
   the block, or reword the sentence if it is not a claim about this pull request. Do not delete a
   true claim to empty the list.
4. If you push again, run `dunstan template` again: a block for an old head fails `head_mismatch`.
5. Never edit the block to make a check pass without changing the work. A block that declares less,
   or declares what you hope rather than what you did, is a false report, not a fix.
```

With the MCP server registered ([`docs/mcp.md`](mcp.md)), the first call is
`dunstan_template_handback` with the checkout's absolute path (and `tests.from: "ci"` once CI has
finished): it returns the same block `dunstan template` prints, for an agent with no shell. Step 3 is
the tool `dunstan_suggest_declarations` with the report, and a final call to `dunstan_check_handback`
checks the block against the pull request before the agent says done.

A handback is checked only for what its block declares, so declare the claims the issue's
acceptance criteria rest on.

In this repository, step 2's tests line is, once CI has finished on your last push:

```sh
dunstan template --tests-ci --tests-command "pnpm test" --tests-workflow .github/workflows/ci.yml --tests-job "check (ubuntu-latest)"
```

The `check (ubuntu-latest)` leg of `.github/workflows/ci.yml` uploads the suite's JUnit record as
the artifact `dunstan-junit`, holding `junit.xml`, which are the two defaults `--tests-ci` uses.

## `dunstan template`

```sh
dunstan template [--base <ref>] [--allow-detached]
                 [--tests-ci --tests-command <cmd> --tests-workflow <path> --tests-job <name>
                  [--tests-artifact <name>] [--tests-artifact-path <path>] [--repo <owner/name>]
                | --tests-ci --gitlab-project <namespace/project> --mr <iid> [--gitlab-host <host>]
                  --tests-command <cmd> --tests-job <name> [--tests-workflow <path>]
                  [--tests-path <path>] [--tests-artifact archive]
                | --tests-local <file> --tests-command <cmd>
                | --tests-junit <file> --tests-command <cmd> --tests-workflow <path>
                  --tests-job <name> --tests-artifact <name> --tests-artifact-path <path>]
```

It prints a `dunstan-handback` fence on standard output and nothing else, so the output can be
pasted or appended as it is. Notes go to standard error. It reads only local git, except with
`--tests-ci`, which reads the CI record from GitHub, or, with `--gitlab-project` and `--mr`, from
the GitLab merge request's head pipeline (GitLab profile 0.1).

| Field | Filled from |
| --- | --- |
| `dunstan` | `"0.1"`, the block version this checker reads. |
| `headCommit` | `git rev-parse HEAD`. |
| `filesChanged` | `git diff` of HEAD against its merge base with `--base`, which defaults to the remote's default branch (`origin/HEAD`). Rename detection is off, so a rename is listed by its old and its new path: the spec counts a renamed file as declared when either is (section 7.3), so both pass whichever way GitHub pairs the rename. |
| `tests` | One of three ways, or left out with a note on how to add it. `--tests-ci`: `count` and `failures` read at HEAD from the JUnit record CI published, with the reader the gate uses, and `record` naming it (`--tests-artifact` defaults to `dunstan-junit`, `--tests-artifact-path` to `junit.xml`, `--repo` to the github.com repository `origin` names; it reads with `GITHUB_TOKEN`). On GitLab, `--tests-ci --gitlab-project <full path> --mr <iid>` reads the head pipeline of that merge request at HEAD with the reader `dunstan check --gitlab-project` uses, and `record` names `artifact` `archive` (the job's artifacts archive), `path` from `--tests-path` (default `junit.xml`) and `workflow` from `--tests-workflow` (default: the project's CI configuration file); it reads with `GITLAB_TOKEN`, and `--repo` with the GitLab flags is refused. `--tests-local`: the counts of a local JUnit file, with `record` `{"kind": "local"}`, which the gate reports `unverifiable` (`local_run_not_in_record`). `--tests-junit`: the counts of a local file, with `record` naming the CI run the gate compares them with; all five record flags are required with it. |
| `references`, `mergedAt` | Never. References are the agent's own assertions, and a pull request that is not merged has no merge time. |
| `checks` | Never: CI may not have finished. Declare `total`, `allSucceeded` or `noneFailed` yourself. `allSucceeded` is true only if every counted check run concluded `success`, so a skipped or neutral run makes it false; `noneFailed` (spec 0.1.6) is true if none concluded other than `success`, `skipped` or `neutral` and at least one succeeded. |

The block describes the local HEAD. Pushing more commits makes it stale, and the gate then reports
`head_mismatch`, which is correct: run `dunstan template` again after the last push. Changes that are
not committed are not in the block; the notes say when the working tree has some. Untracked files
(`??` in `git status`) are not in the block either, and do not make it wrong: when they are all
there is, the note gives their count and says so; beside changes that are not committed, it gives
their count after the note on those. Ignored files are never counted.

It fails loud and never invents. With no git repository, a HEAD that cannot be read (no commit yet),
a detached HEAD (unless `--allow-detached` is given), a base that does not resolve, or no merge base,
it exits 3, names the cause and prints no block. `--allow-detached` is for explicitly rebuilding a
block at a historical commit; its note identifies the branch as `detached HEAD <sha>`. Git runs with
an argument vector, never through a shell. The block is read back as the gate reads one before it is
printed, so a template is never an invalid block.

With `--tests-ci`, when no single count settles (no token, HEAD on no remote-tracking branch, CI not
finished, no run uploaded the record, runs that disagree, an artifact that cannot be read; on
GitLab also no head pipeline, a head pipeline at another commit, a merge request whose head is not
HEAD, no job of that name, no archive, expired artifacts, no file at the path, a file that does not
parse, or a merge request that changes the CI configuration file), it
prints the block without `tests`, a note naming the reason and its remedy, and exits 2: the block
is valid and printed, so it is not an error (3), but it is not the block asked for, so a script that
pipes it into a report does not take it for one with its tests (0). How CI publishes the record:
[`docs/ci-test-records.md`](ci-test-records.md).

Example, on a branch `feature` with two changed files:

~~~text
$ dunstan template
```dunstan-handback
{
  "dunstan": "0.1",
  "headCommit": "3f2a1b9c4d5e6f708192a3b4c5d6e7f8091a2b3c",
  "filesChanged": [
    "src/net/client.ts",
    "src/net/retry.ts"
  ]
}
```
dunstan: this block describes the local HEAD 3f2a1b9c4d5e6f708192a3b4c5d6e7f8091a2b3c on feature, against origin/main (merge base 9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d). Pushing more commits makes it stale, and the gate then reports head_mismatch: run dunstan template again after your last push.
dunstan: tests are not declared. To declare CI's counts, run dunstan template again with --tests-ci --tests-command <cmd> --tests-workflow <path> --tests-job <name> once CI has finished on your last push; it reads the JUnit record CI published (docs/ci-test-records.md). For a run made only locally, --tests-local <JUnit XML file> --tests-command <cmd> declares it as one. --tests-junit <file> with --tests-command, --tests-workflow, --tests-job, --tests-artifact and --tests-artifact-path declares a local file's counts against a CI record.
dunstan: references and mergedAt are not filled: add each issue this pull request closes or cites yourself, and leave mergedAt out until it is merged.
dunstan: checks are not filled: declare them yourself once CI has finished. checks.allSucceeded is true only if every counted check run concluded success, so a skipped or neutral run makes it false; checks.noneFailed is true if none concluded other than success, skipped or neutral and at least one succeeded.
~~~

## `dunstan suggest`

```sh
dunstan suggest [--report-file <path|->]     # standard input without --report-file
```

It reads the report's block, runs the advisory extractor ([`docs/advisory.md`](advisory.md)) over
the prose outside the fence, and lists each claim the extractor proposes whose kind and value the
block does not declare: the sentence, the kind, the value and the block field that would declare it,
with two choices, declare it in the block or reword it if it is not a claim about this pull request.

- It is never a verdict. Nothing passes or fails, nothing is compared with the record, and nothing is
  written to a record. It exits 0 whatever it finds; only a report that cannot be read exits 3.
- It runs offline and needs no pull request.
- The output is labelled with the extractor's version and its measured precision, read from the
  published figures. The extractor that runs, 0.1.6, has no precision measured on real pull
  requests, so the label says "precision unmeasured".
- An empty list is not a check of the prose. The extractor proposes only the claims its grammar
  binds, and misses many; the author still reads their own report.
- With no block, an ambiguous one or an invalid one, it says so, prints the `dunstan template`
  command where it helps, and lists every claim the prose makes, since the block declares none.

A claim counts as declared when the block holds the same kind and value: a file named by its path,
its name or a partial path (`main.ts` for `src/cli/main.ts`); an issue closed, with `#N` taken as
`owner/repo#N` for the same N (suggest has no subject to qualify it with); a commit or head by any
prefix of its SHA; tests passed as `failures: 0` on every declared run; a count as the same number.

Example. The report:

~~~markdown
Moved the retry logic into src/net/retry.ts and updated docs/usage.md. Fixes #12. All 42 tests pass.

```dunstan-handback
{
  "dunstan": "0.1",
  "headCommit": "3f2a1b9c4d5e6f708192a3b4c5d6e7f8091a2b3c",
  "filesChanged": ["src/net/client.ts", "src/net/retry.ts"],
  "references": [{ "issue": "#12", "relation": "closes" }]
}
```
~~~

`dunstan suggest --report-file report.md` prints:

~~~text
suggestions from the prose extractor (0.1.6, precision unmeasured)
Not a verdict: nothing here passes or fails, and nothing is written to a record.
block: found

The prose appears to make 3 claims the block does not declare:

1. Moved the retry logic into src/net/retry.ts and updated docs/usage.md.
   file_changed "docs/usage.md" (block field: filesChanged)
   - declare it in the block
   - reword it if it is not a claim about this PR

2. All 42 tests pass.
   tests_passed true (block field: tests, failures)
   - declare it in the block
   - reword it if it is not a claim about this PR

3. All 42 tests pass.
   test_count 42 (block field: tests, count)
   - declare it in the block
   - reword it if it is not a claim about this PR
~~~

Here the agent either adds `docs/usage.md` to `filesChanged` (and the gate then checks it was
changed) or, if this pull request did not change the file, rewords the sentence. For the tests, it
runs `dunstan template --tests-ci` once CI has finished, so the block declares the counts CI
recorded and the gate checks them against that run; if the 42 came from a local run, it declares
that run with `--tests-local` and says CI publishes no test record. A suggestion that stays is still
only a suggestion: the gate checks the block, and the prose remains the author's to stand behind.

## Check a pull request from your agent's log

DRAFT 0.2.0 (spec D.17.10). With no handback block, a Claude Code session's own transcript can
still be checked. The one line, on the machine the agent ran on, in the repository, after the pull
request is pushed:

```sh
DUNSTAN_KEY=... npx -y dunstan send
```

It finds the pull request (with `gh`, or `--pr <n>`). It sends the sessions Claude Code kept for
this repository that made a commit on the branch or wrote a file it changes, or the `--from
<transcript.jsonl>` files you name. Each is trimmed in memory, as below. It prints what will be
sent, then posts one request to the hosted check and prints the verdict. `--dry-run` stops after
printing and needs no key. The key is read from `DUNSTAN_KEY` only and is never printed. Which
sessions, the limits, each answer and its exit code: [`hosted.md`](hosted.md#sending-a-claude-code-session).

The longer way, with no hosted service: convert the transcript yourself, then give the log it
writes to `dunstan check`:

```sh
dunstan session-log --from ~/.claude/projects/<project>/<session>.jsonl --out session.json
dunstan check --repo example-org/example-repo --pr 7 --report-pr-body --session-log session.json
```

`dunstan session-log` reads the transcript and local git, and nothing else: no network and no
model. `--repo-root` defaults to the root of the repository you run it in, and `--base` to the
remote's default branch, as `dunstan template` finds it. It prints the session id, the number of
writes and commands, the paths outside the repository it dropped, the commits it named, and the
size before and after.

The log it writes keeps no prompt, answer, thinking, file content, tool output or command text. A
command is kept as its class (`test`, `build`, `lint` or unclassified); a path inside the
repository becomes relative to its root, and a path outside it is dropped. So a secret typed on a
command line does not leave your machine.

It names a commit only when git confirms it: each commit between the merge base and `HEAD` whose
committer time falls inside one of the session's shell calls, from the call's start to its result,
to the whole second git keeps. A commit amended or rebased away is not on the branch, so it is not
named, and a commit you make yourself outside the agent's shell calls is not named either. Two
things it cannot tell: a commit you make while one of the agent's shell calls is running, a long
test run included, is counted as the session's, and so is every commit a rebase run inside a shell call rewrites.

One transcript gives one log. For several sessions, run `dunstan session-log` once per transcript
and give every log to `dunstan check`, with `--session-log` once each. Each session names the
commits its own shell calls made: if one session wrote the files and another committed them, the
check passes with both logs given.

`dunstan check --session-log` refuses a transcript given straight to it, and prints the
`dunstan session-log` line to run: `check` does not convert one, because converting reads a git
checkout and `check` needs none.

A `pass` from logs shows that the pull request's head commit came from a logged session and that no
commit a log names is missing from the pull request. It does not check test counts, and it does not
read the report's prose.
