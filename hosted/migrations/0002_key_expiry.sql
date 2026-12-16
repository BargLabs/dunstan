-- Key expiry and repository binding, for the free first offer: a trial key works for one repository
-- and stops working 30 days after it is issued (hosted/scripts/issue-key.ts --expires-in-days,
-- --repository). Both columns are nullable, and a key issued before this migration has NULL in both
-- and behaves as it did.

-- When the key stops working: an ISO 8601 UTC instant as Date.prototype.toISOString writes it
-- (`2026-11-03T00:00:00.000Z`), so that instants compare correctly as text (the sweep's DELETE).
-- NULL: the key does not expire. A key is accepted while its expiry is after the Worker's clock.
-- The check holds it to that form by writing it back: SQLite's strftime gives the same text only
-- for a valid instant in exactly that form. (D1 refuses a GLOB pattern this long.)
ALTER TABLE api_keys ADD COLUMN expires_at TEXT CHECK (
  expires_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', expires_at) IS expires_at
);

-- The one repository the key works for, `owner/name`, compared without regard to case as GitHub
-- compares them. NULL: every repository in the installation.
ALTER TABLE api_keys ADD COLUMN repository TEXT CHECK (
  repository IS NULL OR repository GLOB '?*/?*'
);
