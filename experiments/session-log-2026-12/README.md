# Session-log claims, stage 1: the extractor, December 2026

Today Dunstan has one claim source: the `dunstan-handback` block the agent declares. With no block,
the record is `unverifiable: block_missing` and nothing can be checked. If two agent sessions made
the change and only the second wrote the report, nothing it declares covers the first.

A coding-agent harness can write a **session log**: a timeline of hook events (`preToolUse`,
`postToolUse`, `beforeSubmitPrompt`, `afterAgentResponse`, `sessionEnd`, …), each with an
`eventId`, an `event` name and a `ts`, plus a top-level `sessionId`, `parentSessionId`,
`affectedEntities` (for example `[{"gitCommit": "<id>"}]`) and `provider` (harness, agent,
models). Tool events carry the producer's own field names: `tool_name`, `tool_use_id`,
`tool_input` (for a shell tool, `tool_input.command`) and, for file tools, `path_hashes`, an object
from an absolute path to a hash or `null`.

This experiment reads such a log and **proposes observed claims** by fixed rules. It is stage 1:
it writes no record, checks nothing against GitHub and is outside `src/`. Its job is to show, with
counts, what the rules find and what they miss. Stage 2 (DRAFT D.17) is where claims would enter a
record.

## Two rules

1. **No model.** No model, no network and no clock anywhere in the path. Rules read tool events
   only. The output is a pure function of the log, the options and `rules.json`.
2. **Prose never becomes a claim.** Prompt and response text, tool output and any other free text
   propose nothing. Those events are counted by event name only.

## What it proposes

Each claim is `{kind, sessionId, eventId, value, note?}`, in timeline order: the `provider` claim,
then the claims of the events in the order the log gives them, then `commit_produced`.

| `kind` | From | Notes |
| --- | --- | --- |
| `provider` | `provider` | harness, agent and model names as given; nothing is checked |
| `file_written` | a `postToolUse` of a write tool | one per path: the `path_hashes` keys, or else `tool_input.file_path` / `path` (and `notebook_path` for `claude-code`). `mapped`, `completed` and `hashGiven` are booleans; the hash itself is never output. A path outside `--repo-root`, or one with a `.`, `..` or empty segment, is `value: null, mapped: false, note: "unmapped"`, and its absolute path is not output. A write tool's `preToolUse` with no `postToolUse` of the same `tool_use_id` gives `completed: false, note: "not_completed"` |
| `command_run` | a `preToolUse` of a shell tool with a string `tool_input.command` | `class` is `test`, `build`, `lint` (first matching pattern list in `rules.json`) or `unclassified`; `completed` is whether a `postToolUse` of the same `tool_use_id` exists; `exitStatus` only from an integer `exit_code` / `exitCode` on the `postToolUse` (or its `tool_response`). Nothing is inferred from output text |
| `commit_produced` | each `affectedEntities[].gitCommit` | `note` is `sha1` (40 lowercase hex), `sha256` (64 lowercase hex) or `unrecognised_form` |

The patterns are anchored at the start of the command, so a compound command (`cd x && pnpm test`)
is `unclassified` in this stage; the `unclassifiedCommands` count is how much that misses.

A harness is matched to an **adapter** in `rules.json` by `provider.harness.name`. There are two,
`cursor` and `claude-code`. A harness with no adapter proposes nothing at all: every tool event is
counted as `unsupported_harness`. That is never an error and never a pass.

Every output carries **counts**: events by name, tool events by adapter outcome (`write`, `shell`,
`other_tool`, `unsupported_harness`), claims by kind, `unclassifiedCommands`, `unmappedPaths` and
`notCompletedWrites`.

With **`--pr-files`** (a JSON array of repository paths a person copies from the pull request), the
output adds `comparison: {writtenNotInPullRequest, inPullRequestNotWritten}`, each a sorted path
list computed from mapped `file_written` claims only. That is how stage 1 measures coverage without
reading GitHub.

## What it does not do

- It reads no repository file, and no hash value leaves it: section 2 of the spec says a checker
  must not read, store or digest file contents, so a content hash in a log names nothing this
  project may compare.
- It does not decide whether a test passed, from output text or otherwise.
- It does not read GitHub, CI or check runs, and writes no record.
- It does not map a path outside the repository root, or one that needs `..` to get there.

## The rules digest

The output carries `rules: {version, sha256}`. The digest is SHA-256 over the canonical JSON bytes
of `rules.json` (`sha256Canonical` in `src/spec/jcs.ts`), as D.11.3 does for the advisory grammar,
so any change to a word list or a pattern changes it. `extract.mjs` restates the canonical form so
it runs under plain `node`; the tests hold it to `sha256Canonical`. For `rules.json` as committed
(`session-log-rules-0.0.1`):

```
3d0064f15f8b5555146690e4d6b9246a74ddce9e1abc955e07bcd7efd6210b7a
```

## The transcript converter

`claude-code.mjs` turns a session transcript (JSONL) of the harness the `claude-code` adapter
names into the timeline above: an
assistant `tool_use` block becomes a `preToolUse`, and the user `tool_result` for its id becomes a
`postToolUse`. `provider.harness.name` is `claude-code`, the models are the assistant messages'
`model`, and `sessionId` is the transcript's `sessionId`. Text, thinking and every other block are
dropped, and so is a tool result's content. `tool_input` keeps only `file_path`, `path`,
`notebook_path` and `command`, so file contents and edit strings never reach the log. It emits no
`affectedEntities`: a transcript does not state commits, and command output is not parsed for them.

## Running it

```
node experiments/session-log-2026-12/claude-code.mjs transcript.jsonl > log.json
node experiments/session-log-2026-12/extract.mjs log.json --repo-root /home/dev/example-repo
node experiments/session-log-2026-12/extract.mjs log.json --repo-root /home/dev/example-repo --pr-files pr-files.json
```

It prints JSON to stdout. A missing `--repo-root` or an unknown argument exits 2.

`extract.test.mjs` runs on hand-made fixtures in `fixtures/` only (paths under
`/home/dev/example-repo/`), with no real session log or transcript. `fixtures/expected.json` is the
output on each fixture, apart from `rules`, and the tests hold the extractor to it.
