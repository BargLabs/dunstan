-- The claim meter ledger knows a change by its repository's id as well as its name, so that a rename
-- does not count it twice and another repository that takes the old name does not date it. GitHub's
-- id, from the pull request the check read. NULL: a row written before this, or by a check that did
-- not read it (an 'operator' installation's); such a row is known by its name alone. One row at most
-- has the id of a change's repository (NULLs do not conflict). A row whose name another repository now
-- has is kept under `<name>@<id>`, which GitHub gives no repository.
ALTER TABLE claim_meter_prs ADD COLUMN repository_id INTEGER;
CREATE UNIQUE INDEX claim_meter_change ON claim_meter_prs (installation_id, repository_id, pull_number);
