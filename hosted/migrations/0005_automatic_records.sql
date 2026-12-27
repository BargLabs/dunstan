-- Automatic records (docs/hosted.md, "Automatic records"). Off for every installation until a
-- repository administrator turns it on: no row here, no automatic record.

-- One row per repository with automatic records on. BargLabs/darz-hosted writes it, after a fresh
-- GitHub authorization shows the person is an administrator of the repository. `mode` is which merged
-- pull requests get a record: 'agent', those a selection signal names; 'every', all of them. A
-- "do not check" label excludes a pull request from both. The repository is known by its id, so a
-- rename keeps the setting; `repository` is owner/name when it was set.
CREATE TABLE automatic_repositories (
  installation_id INTEGER NOT NULL REFERENCES installations (id) ON DELETE CASCADE,
  repository_id INTEGER NOT NULL,
  repository TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('agent', 'every')),
  enabled_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (installation_id, repository_id)
);

-- One row per merged pull request whose automatic record is not made yet, or could not be made.
-- Written when GitHub reports the merge and deleted when the check ends. `failed` is a stable code,
-- set when no further try will be made; a failed row is kept 90 days, then swept.
CREATE TABLE automatic_checks (
  installation_id INTEGER NOT NULL REFERENCES installations (id) ON DELETE CASCADE,
  repository_id INTEGER NOT NULL,
  repository TEXT NOT NULL,
  pull_number INTEGER NOT NULL,
  head_sha TEXT NOT NULL CHECK (length(head_sha) = 40),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  failed TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (installation_id, repository_id, pull_number)
);
CREATE INDEX automatic_checks_due ON automatic_checks (failed, next_attempt_at);
