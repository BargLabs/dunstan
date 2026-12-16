-- Preserve existing operator-managed installations until billing explicitly changes their plan.
ALTER TABLE installations ADD COLUMN plan TEXT NOT NULL DEFAULT 'operator'
  CHECK (plan IN ('operator', 'trial', 'free', 'pro', 'team', 'regulated'));
ALTER TABLE installations ADD COLUMN billing_revision INTEGER NOT NULL DEFAULT 0
  CHECK (billing_revision >= 0);
