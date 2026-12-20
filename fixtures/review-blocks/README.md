# Review-block fixtures (DRAFT D.18)

Each directory is one recorded case: `case.json` holds the report checked (`report`, one string per
line), the GitHub answers the check reads (`scenario`, the form `src/__tests__/fake-github.ts`
answers from) and what the record must say (`expected`). `src/pipeline/review-blocks.test.ts` runs
each through `checkPullRequest` with no network.

The commits are made up and named by the hex digit pair they repeat:

| Commit | What it is |
| --- | --- |
| `a0…` | the agent's first commit |
| `a1…` | the agent's head, the one its handback block names |
| `b1…`, `b2…` | commits a reviewer or the operator pushed after it |
| `c0…` | a base-branch commit both sides share |
| `c1…` | a base-branch commit merged into the pull request after the agent's head |
| `d1…` | the merge of the base that brings `c1…` in |

| Case | What it covers |
| --- | --- |
| `01-no-review-block` | the head moved, no review block: the verdict is today's |
| `02-handback-names-head` | the handback names the head: unchanged |
| `03-one-review-commit` | one review commit, chain holds; `src/review.ts` is not in the agent's diff |
| `04-two-pushes` | two pushes, two blocks chained: passes |
| `05-gap` | a commit no block lists: today's verdict, and the commit named |
| `06-files-changed-missing` | a block's `filesChanged` misses a file: chain fails |
| `07-commit-outside-range` | a block lists a commit outside its range: chain fails |
| `08-base-merge` | a merge of the base after the agent's head is excluded |
| `09-compare-truncated` | GitHub's comparison lists fewer commits than its total |
| `10-pull-request-commits-truncated` | the pull request's commit list is short of its count |
| `11-false-file-claim` | the chain holds and the handback still claims a file the pull request lacks |
| `12-agent-changed-review-file` | the agent changed `src/review.ts` without declaring it and a review block lists it: still `undeclared_file` |
| `13-agent-compare-truncated` | the agent's own comparison was not read in full: no row is dropped, the head row passes |
| `14-agent-compare-unreadable` | the agent's own comparison could not be read: the same |
