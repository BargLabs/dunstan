# Runbook: provisioning and deploying the hosted tier

Every command here is for the **operator** to run, with the operator's own Cloudflare login and
GitHub account. None is run by an agent: creating the GitHub App, the Cloudflare resources and the
secrets, and every deploy, are the operator's keystrokes.

Run everything from the root of a clean checkout of a merged commit on `main`, and every step on
the same machine: wrangler's login (step 0) and the files steps 3 to 5 write to `$HOME` exist only
there. `wrangler` is the version pinned in the lockfile; always call it as
`pnpm exec wrangler ... --config hosted/wrangler.toml`.

This repository is exported from a private development repository: each release replaces this
repository's tracked tree with the development repository's, and deletes every tracked file the
development repository lacks. So the two committed changes below (steps 2 and 5) land in the
development repository first, and here either through the next release or as the identical change
in a pull request to `main`. A change made only here is undone by the next release.

The command blocks carry no comments, so each can be pasted whole into zsh, which does not treat
`#` as a comment at an interactive prompt.

What the Worker is and what it keeps: [`docs/hosted.md`](../hosted.md).

## 0. Before you start

```sh
git switch main && git pull --ff-only && git status --porcelain
pnpm install --frozen-lockfile
pnpm exec wrangler login
pnpm exec wrangler whoami
```

`git status --porcelain` must print nothing, and `whoami` must name the Barg Labs account.

Decide the Worker's host name, for example `dunstan.barglabs.ai` (a zone on the same Cloudflare
account). Below it is `$HOST`:

```sh
export HOST=dunstan.barglabs.ai
```

## 1. The R2 bucket, EU jurisdiction, with the 90-day lifecycle rule

```sh
pnpm exec wrangler r2 bucket create dunstan-records --jurisdiction eu --config hosted/wrangler.toml
pnpm exec wrangler r2 bucket lifecycle add dunstan-records expire-records records/ \
  --expire-days 90 --jurisdiction eu --config hosted/wrangler.toml
pnpm exec wrangler r2 bucket lifecycle list dunstan-records --jurisdiction eu --config hosted/wrangler.toml
```

The last command must show `expire-records`, prefix `records/`, expiring after 90 days. That rule is
the backstop for the retention promise: it deletes every record after 90 days whatever the Worker
does.

## 2. The D1 database, EU jurisdiction

```sh
pnpm exec wrangler d1 create dunstan-hosted --jurisdiction eu --config hosted/wrangler.toml
```

It prints the new database's `database_id`. Put it in `hosted/wrangler.toml` in place of
`REPLACE_WITH_THE_ID_WRANGLER_D1_CREATE_PRINTS`, together with the route for `$HOST`:

```toml
routes = [{ pattern = "dunstan.barglabs.ai", custom_domain = true }]
```

Neither is a secret. Land both in the development repository, then here (see the top of this
runbook): a `wrangler.toml` changed only here would lose the database id and the route at the next
release. Then create the tables:

```sh
pnpm exec wrangler d1 migrations apply dunstan-hosted --remote --config hosted/wrangler.toml
```

The same command applies a later migration (any new file in `hosted/migrations/`) to a database that
already exists, before the deploy that needs it. Wrangler lists the migrations it has not applied and
asks before applying them. Migration `0002_key_expiry.sql` adds `expires_at` and `repository` to
`api_keys`; every key issued before it gets NULL in both and keeps working as it did. Check that it
landed:

```sh
pnpm exec wrangler d1 execute dunstan-hosted --remote --config hosted/wrangler.toml \
  --command "SELECT name FROM pragma_table_info('api_keys')"
```

Migration `0003_billing_plan.sql` adds `plan` and `billing_revision` to `installations`; every
installation made before it is `operator` and keeps working as it did. Migration
`0004_trial_free_cap.sql` adds `trial_ends_at` to `installations` and the tables `claim_meter_prs`
(the usage ledger) and `free_cap_leases`. Apply 0004 before deploying the Worker that reads them.
Check that 0004 landed:

```sh
pnpm exec wrangler d1 execute dunstan-hosted --remote --config hosted/wrangler.toml \
  --command "SELECT name FROM sqlite_master WHERE name IN ('claim_meter_prs', 'free_cap_leases')"
```

The list must end with `expires_at` and `repository`.

Migration `0005_automatic_records.sql` adds `automatic_repositories` and `automatic_checks`, both
empty. Apply it before deploying the Worker that reads them, and before the darz-hosted deploy that
writes the first. An App created before it also needs the event: in the App's settings, Permissions
and events, Subscribe to events, tick Pull request. It changes no permission. Do it last, once the
Worker is deployed.

Migration `0006_meter_repository_id.sql` adds `repository_id` to `claim_meter_prs`, NULL in every row
there is; the Worker fills it in as it writes. Apply it before deploying the Worker that writes it. The
Worker before it, and darz-hosted, work with it as without.

Migration `0007_key_repositories.sql` adds `repositories` to `api_keys`, NULL in every row there is: the
repositories a key works for on a paid plan. Apply it before deploying the Worker that reads it, and
before the darz-hosted deploy that writes it. From that Worker on, a key on a paid plan works only for
the repositories it was made for; a key that names none still works for all of them.
Rolling back to an earlier Worker makes every key on a paid plan work for the whole installation again.

Signal A of the hosted selection reads the agent-account list `hosted/agent-accounts.json`, a JSON
list of GitHub logins, published on `main` in BargLabs/dunstan with each release. The Worker reads
it from its build, so it needs no variable. The plain variable `AGENT_ACCOUNTS`, if the operator
sets one, overrides the file; set but not a JSON list of logins, signal A is not read, and the file
is not used in its place. A change to the list lands in the development repository like steps 2
and 5, and takes effect with the next deploy.

darz-hosted reads the same list as its variable `DARZ_AGENT_ACCOUNTS`. Set it from the file, from
the root of darz-hosted's checkout, with `$DUNSTAN` the path of this checkout:

```sh
jq -c . "$DUNSTAN/hosted/agent-accounts.json" | pnpm exec wrangler secret put DARZ_AGENT_ACCOUNTS
```

Set it again whenever the file changes.

## 3. The GitHub App, from the committed manifest

[`hosted/github-app-manifest.json`](../../hosted/github-app-manifest.json) declares the App:
read-only permissions (Metadata, Pull requests, Checks, Issues, Deployments, Actions, Contents),
the `pull_request` event, the webhook at `https://$HOST/v0.1/webhooks/github`, and the Contents: read caveat in its
description. Write the creation page and open it:

```sh
node --experimental-strip-types hosted/scripts/manifest-form.ts --origin "https://$HOST" --org BargLabs \
  > "$HOME/dunstan-app-manifest.html"
open "$HOME/dunstan-app-manifest.html"
```

Press the button, check the permissions GitHub shows (all read-only, as above), and create the App.
GitHub then sends the browser to this runbook's URL with `?code=<code>` appended. Within an hour,
exchange the code for the App's credentials (the file holds the App's private key: keep it out of
the repository):

```sh
gh api -X POST "/app-manifests/<code>/conversions" > "$HOME/dunstan-app.json"
jq '{id, slug, html_url, permissions, events}' "$HOME/dunstan-app.json"
```

## 4. The GitHub App's secrets

```sh
jq -j .id "$HOME/dunstan-app.json" \
  | pnpm exec wrangler secret put GITHUB_APP_ID --config hosted/wrangler.toml
jq -j .pem "$HOME/dunstan-app.json" \
  | pnpm exec wrangler secret put GITHUB_APP_PRIVATE_KEY --config hosted/wrangler.toml
jq -j .webhook_secret "$HOME/dunstan-app.json" \
  | pnpm exec wrangler secret put GITHUB_WEBHOOK_SECRET --config hosted/wrangler.toml
```

## 5. The record signing key

An ed25519 key without a passphrase (the Worker cannot prompt for one), for the principal named in
`hosted/wrangler.toml` (`RECORD_SIGNER`):

```sh
ssh-keygen -t ed25519 -N '' -C dunstan-hosted@barglabs.ai -f "$HOME/dunstan-record-signing-key"
pnpm exec wrangler secret put RECORD_SIGNING_KEY --config hosted/wrangler.toml \
  < "$HOME/dunstan-record-signing-key"
printf 'dunstan-hosted@barglabs.ai namespaces="dunstan-record" %s\n' \
  "$(cut -d' ' -f1,2 "$HOME/dunstan-record-signing-key.pub")" >> docs/security/record-signers
ssh-keygen -l -E sha256 -f "$HOME/dunstan-record-signing-key.pub"
```

Land the `docs/security/record-signers` change in the development repository, then here (see the
top of this runbook). It is how customers verify hosted records: a line added only here would be
deleted by the next release, and every hosted record would then fail to verify against the published
signer list. Keep the private key in the password manager, then delete the local files:

```sh
rm "$HOME/dunstan-record-signing-key" "$HOME/dunstan-record-signing-key.pub" \
   "$HOME/dunstan-app.json" "$HOME/dunstan-app-manifest.html"
pnpm exec wrangler secret list --config hosted/wrangler.toml
```

The list must show `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET` and
`RECORD_SIGNING_KEY`.

## 6. Build and deploy

From a clean checkout of the merged commit that carries the steps 2 and 5 changes:

```sh
git status --porcelain
pnpm install --frozen-lockfile
pnpm build:hosted
pnpm exec wrangler deploy --config hosted/wrangler.toml
curl -sS "https://$HOST/v0.1/health" | jq -r '.checker.digest.sha256, .spec'
grep -o "SPEC_VERSION = '[^']*'" src/spec/constants.ts
```

`git status --porcelain` must print nothing, and `pnpm build:hosted` prints
`<digest>  hosted/dist/checker.mjs`. `health` must report that digest, and as `spec` the
`SPEC_VERSION` the last line prints: the specification version of the commit you deployed. Wrangler
uploads `hosted/dist/` as built (`no_bundle = true`), so that digest is the digest of what runs.

## 7. An installation and its API key

Install the App on an account (from the App's page, `jq -r .html_url` in step 3). The
`installation.created` webhook records it:

```sh
pnpm exec wrangler d1 execute dunstan-hosted --remote --config hosted/wrangler.toml \
  --command "SELECT id, account, retention_days, deleting FROM installations"
```

Issue the key and capture it in the same command. `issue-key.ts` prints it once, on its own line
under a label line, and only its SHA-256 is kept, so a key copied off the screen by hand (or the label
copied instead) is lost for good. A key is `dunstan_` and 43 base64url characters, 51 in all:

```sh
export DUNSTAN_KEY="$(node --experimental-strip-types hosted/scripts/issue-key.ts --installation <id> | grep -xE 'dunstan_[A-Za-z0-9_-]{43}')"
printf '%s\n' "${#DUNSTAN_KEY}"
```

The second line must print `51`. Anything else means a key was issued but not captured: revoke it
(below, by its `created_at`) and issue another. Then copy the key (`pbcopy` is macOS's clipboard), paste it into the
password manager, and clear the clipboard and the variable:

```sh
printf '%s' "$DUNSTAN_KEY" | pbcopy
```

```sh
pbcopy < /dev/null
unset DUNSTAN_KEY
```

Send the key to the customer over a private channel. Never take a key with `read -s` in a block
pasted whole: it reads the next pasted line as the key, and the rest of the block runs without it.

### A trial key (the free first offer)

A trial key works for one repository and stops working 30 days after it is issued; the daily sweep
then deletes it. Issue and capture it as above, with the two limits added:

```sh
export DUNSTAN_KEY="$(node --experimental-strip-types hosted/scripts/issue-key.ts --installation <id> --expires-in-days 30 --repository <owner>/<repo> | grep -xE 'dunstan_[A-Za-z0-9_-]{43}')"
printf '%s\n' "${#DUNSTAN_KEY}"
```

The second line must print `51`, as above. The script also prints `Expires:` and `Repository:`
lines, which the capture leaves out; read them back with the listing below. `--expires-in-days`
takes 1 to 90. A key used after it expires answers `401` `key_expired`, and a key used for another
repository answers `403` `key_not_for_repository`. Records already stored follow the
installation's retention, not the key.

### Listing and revoking keys

List every key, or one installation's with `--installation <id>`. Each row shows the installation,
the account, when the key was issued, when it expires (`never`), the repositories it is for (`all`)
and the first 12 characters of its SHA-256; never the whole hash:

```sh
node --experimental-strip-types hosted/scripts/list-keys.ts
```

Revoke one key by the `created_at` the listing shows (for instance one issued but not captured),
or every key an installation has. A revoked key stops working at once; the installation and its
records are untouched:

```sh
node --experimental-strip-types hosted/scripts/revoke-key.ts --installation <id> --created-at <created_at>
```

```sh
node --experimental-strip-types hosted/scripts/revoke-key.ts --installation <id>
```

Each prints how many keys it revoked. List again to check.

### Retention

To change how long an installation's records are kept (0 stores no record, and the
usage ledger is still kept; at most 90):

```sh
node --experimental-strip-types hosted/scripts/set-retention.ts --installation <id> --days <0-90>
```

## 8. Smoke test

On a pull request in the installed account whose body carries a `dunstan-handback` block:

```sh
jq -n --arg r "$(gh pr view <n> --repo <owner>/<repo> --json body -q .body)" \
  '{repository: "<owner>/<repo>", pullRequest: <n>, report: $r}' > request.json
curl -sS "https://$HOST/v0.1/check" -H "authorization: Bearer <key>" \
  -H 'content-type: application/json' -d @request.json > response.json
jq -j .record response.json > record.json && jq -j .signature response.json > record.json.sig
dunstan verify record.json --sig record.json.sig --allowed-signers docs/security/record-signers
dunstan check --repo <owner>/<repo> --pr <n> --report-pr-body --out local.json
jq -c '.predicate | {verdict, digests}' record.json local.json
```

The last command prints two lines, and they must agree.

## Afterwards

- **Uninstall.** Deleting an installation removes its keys, records and usage ledger at once; the daily sweep
  (`17 3 * * *` UTC) finishes any interrupted deletion and catches an uninstall whose webhook was
  lost. Check with the `SELECT` in step 7.
- **Request logs.** `hosted/wrangler.toml` turns on Workers Logs for the Worker's own three
  console lines only (an internal error's type and frames; the counts of the sweep and of the
  automatic checks), with invocation logs and
  traces off. Read them in the Cloudflare dashboard under the `dunstan-hosted` Worker's Logs tab.
  Cloudflare keeps them 7 days. `docs/hosted.md`, "What is kept", states this to customers, and the
  privacy notice must say the same before the first deploy that carries the setting.
- **Roll back** a deploy: `pnpm exec wrangler rollback --config hosted/wrangler.toml`.
- **Rotate the signing key:** repeat step 5 with a new key, deploy, and add `valid-before="<date>"`
  to the old key's line in `docs/security/record-signers` so records it signed still verify. A key
  that may have leaked goes to `docs/security/record-revocations` instead. Both files land as in
  step 5: in the development repository, then here.
