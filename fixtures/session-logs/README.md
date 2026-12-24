# Hand-made session logs (DRAFT 0.2.0, spec D.17)

Every file here is written by hand for the tests of `src/sessionlog/` and `dunstan check
--session-log`. None is a real session log or transcript. Paths are under
`/home/dev/example-repo/`, the repository is `example-org/example-repo`, and ids are made up.

- `cursor-write.json`: exactly the top-level members `sessionId`, `affectedEntities`, `provider`
  and `timeline`; a Cursor `Write` whose `preToolUse` has a `null` hash and whose `postToolUse`
  has the SHA-256 of the empty input. `cursor-write-events.json` is the same log with `timeline`
  renamed `events`, which `--session-log` refuses.
- `cursor-commands.json`: shell commands, one with `--token=abc123` and one unclassified, and a
  write inside and one outside the repository root.
- `cursor-prose.json`: a prompt and a response that say "I changed src/a.ts and all tests pass",
  and no tool event.
- `cursor-parent.json` and `cursor-child.json`: two sessions linked by `parentSessionId`; the
  child has a write that never completed.
- `corpus.json`: the log `src/acceptance/session-log-corpus.test.ts` adapts to each fixture of
  the corpus: `FIRST_FILE` becomes the fixture's first changed file and `HEAD_SHA` its head.
- `compare-differ.json`, `compare-build-output.json`, `compare-rename.json` and
  `compare-unknown-harness.json`: the logs `src/cli/session-log-compare.test.ts` compares with a
  hand-made block (D.17.8). The first writes a declared file, an undeclared pull request file and a
  file outside the pull request, runs `pnpm build` and names a commit that is not the head; the
  second edits `src/a.ts` and runs `pnpm build` through `Bash` before a block that declares
  `action/dist/index.mjs`; the third writes a renamed file's new path; the fourth is of a harness
  with no adapter.
- `no-block-head.json`: the log `src/cli/session-log-verdict.test.ts` checks with no block (D.17.9):
  it writes `src/a.ts` and a file outside the pull request, runs an unclassified command and names
  the pull request's head as the commit it produced.
- `claude-code-transcript.jsonl`: a hand-made transcript for the converter in
  `src/sessionlog/claude-code.ts`.
- `fake-secrets.json`, `fake-secrets-events.json` and `claude-code-fake-secrets.jsonl`: the logs
  `src/cli/session-log-secrets.test.ts` and `hosted/test/session-log-secrets.test.ts` use to prove
  that no secret in a log reaches a record, a response or a log line (#222). Each holds the three
  fake secrets of `src/__tests__/fake-secrets.ts`: one in a reasoning block (`redacted_thinking`,
  `encrypted_content`, and in the transcript a `thinking` block), one in a shell command a rule
  reads, one in tool output. `fake-secrets-events.json` has `events` where a log has `timeline`, so
  the extractor refuses it. None of the strings is a real secret or fits a provider's token format.
