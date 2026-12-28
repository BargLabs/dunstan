-- The repositories a key works for on a paid plan: a JSON list of `owner/name`, compared without regard
-- to case as GitHub compares them. NULL: the one in `repository` alone, or, when that is NULL too, every
-- repository in the installation (a key Barg Labs issued for all of them). `repository` stays the one a
-- key works for on Free and the trial, so a key with a list always names it: a Worker that does not read
-- the list refuses more than it should off a paid plan, never less.
ALTER TABLE api_keys ADD COLUMN repositories TEXT CHECK (
  repositories IS NULL OR (
    repository IS NOT NULL AND json_valid(repositories) AND json_type(repositories) = 'array'
    AND json_array_length(repositories) > 0
  )
);
