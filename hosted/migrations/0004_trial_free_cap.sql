-- Trial to Free and the Free cap (docs/hosted.md, "Plans"). Plan and billing_revision came in
-- 0003. Existing installations keep plan 'operator' and no trial end.

-- When a self-serve trial ends: an instant in the form api_keys.expires_at uses (0002). A trial
-- installation is uncapped until then and on Free from then on. NULL: no trial end recorded.
ALTER TABLE installations ADD COLUMN trial_ends_at TEXT CHECK (
  trial_ends_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', trial_ends_at) IS trial_ends_at
);

-- The claim meter ledger: one row per pull request the hosted check made a record for, kept apart
-- from the records' retention so that usage and the cap hold when retention is 0. `repository` is
-- owner/name in lower case. `has_checked_claim` is 1 once any record for the pull request checked
-- a claim, and never goes back to 0. `signals_read_json` lists the selection sources read and
-- `signals_json` those of them that matched. `merged_at` and `billing_month` (YYYY-MM, UTC) are
-- set once a merge is read. `closed_unmerged` marks a pull request read as closed without a merge.
CREATE TABLE claim_meter_prs (
  installation_id INTEGER NOT NULL REFERENCES installations (id) ON DELETE CASCADE,
  repository TEXT NOT NULL,
  pull_number INTEGER NOT NULL,
  first_record_id TEXT NOT NULL,
  last_record_id TEXT NOT NULL,
  record_count INTEGER NOT NULL DEFAULT 1,
  has_checked_claim INTEGER NOT NULL CHECK (has_checked_claim IN (0, 1)),
  signals_json TEXT NOT NULL DEFAULT '[]',
  signals_read_json TEXT NOT NULL DEFAULT '[]',
  merged_at TEXT,
  closed_unmerged INTEGER NOT NULL DEFAULT 0 CHECK (closed_unmerged IN (0, 1)),
  billing_month TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_merge_read_at TEXT,
  PRIMARY KEY (installation_id, repository, pull_number)
);
CREATE INDEX claim_meter_month ON claim_meter_prs (installation_id, billing_month);
CREATE INDEX claim_meter_unmerged ON claim_meter_prs (
  installation_id, has_checked_claim, closed_unmerged, merged_at
);

-- Work leases for a Free installation's new checks: one per pull request, taken in one conditional
-- insert before the check runs and removed when its result enters the ledger.
CREATE TABLE free_cap_leases (
  installation_id INTEGER NOT NULL REFERENCES installations (id) ON DELETE CASCADE,
  repository TEXT NOT NULL,
  pull_number INTEGER NOT NULL,
  attempt_token TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (installation_id, repository, pull_number)
);
CREATE INDEX free_cap_leases_expiry ON free_cap_leases (installation_id, expires_at);
