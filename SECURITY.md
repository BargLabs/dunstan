# Security

Dunstan reads records: a repository's pull requests, commits, check runs, workflow runs, deployments and test-report artifacts. It never requests file contents, and it writes nothing to GitHub or GitLab except the GitHub Action's own `dunstan` check run on the commit it checked. A way to make it read file contents, or write anything else, is a security issue.

So is a way to make Dunstan report `pass` for a claim the record does not support. Dunstan is meant to fail closed: a claim the record cannot answer is `unverifiable`, never a pass by absence.

The hosted check has its own boundaries, set out in [`docs/hosted.md`](docs/hosted.md):

- every request the Worker makes passes a fixed allowlist ([`hosted/src/transport.ts`](hosted/src/transport.ts)) before it is sent, and the allowlist refuses every route that returns file contents;
- the GitHub App has no write permission of any kind;
- API keys are shown once and stored only as SHA-256 hashes, and a key works only for its own installation, within its expiry and, when it is bound, for its one repository;
- every record is signed, and `dunstan verify` recomputes its verdict offline.

A request that gets past the allowlist, a key that works outside its installation, expiry or repository, a record whose contents or signature can be forged, or any way to read data the documentation says is not kept: each is a security issue.

## Reporting a vulnerability

Use GitHub's private vulnerability reporting on this repository: the **Security** tab, then **Report a vulnerability**. Please do not open a public issue for a security problem.

Include:
- the Dunstan version or commit, or for the hosted check, the time of the request;
- the command, workflow or request you ran;
- what you expected;
- what happened.

Remove any token or API key from logs before you send them.

For a privacy question about the hosted check, or to ask for your data to be deleted, write to legal@barglabs.ai.

## Supported versions

Only the latest release receives fixes. The hosted check runs a commit on `main`, and `GET /v0.1/health` reports the digest of the checker it runs.
