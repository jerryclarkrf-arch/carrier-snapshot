# Admin console (`/admin`)

An operations view for the carrier data pipeline: live health, manual sync
triggers, run history, and the signed-up user list.

## Access

Sign in with an email listed in **`ADMIN_EMAILS`** (comma-separated, lower-case).

```dotenv
ADMIN_EMAILS=rizzwanshahid@gmail.com
```

The check is deliberately **fail-closed**: with the variable unset nobody is an
admin. `proxy.ts` sends signed-out visitors to `/auth/sign-in`; anyone signed in
with an email that is not on the list gets a **404** (the route's existence is
not disclosed). `robots: noindex` is set on the whole `/admin` tree.

## What it shows

| Section | Source |
|---|---|
| Active index card | `carrierIndexStats()`, `filterIndexStatus()` — rows, size, last successful sync, filter-column readiness, size bar against the ~850 MB target |
| Inactive index card | `inactiveIndexStats()`, `inactiveIndexStatus()` — rows, size, last sync, whether a full pass completed |
| Live census card | `sodaCooldown()` plus the last manual probe (`census_health_checks`) |
| Scheduled syncs | `ADMIN_JOBS` — one "Run now" button per workflow |
| Run history | `carrier_index_sync_runs` from **both** Neon projects + the latest GitHub Actions runs |
| Signed-up users | `neon_auth."user"` (Managed Better Auth) joined to `watches` for watchlist counts |
| Admin actions | `admin_actions` audit trail of every trigger/probe |

## Manual runs

Long jobs cannot run inside a request, so the buttons dispatch the **same GitHub
workflows the schedule uses** (`workflow_dispatch`) and the table shows the run
plus a link to it.

Required secret:

| Variable | Purpose |
|---|---|
| `GITHUB_DISPATCH_TOKEN` | Fine-grained PAT with **Actions: write** and **Metadata: read** on the repo that runs the schedules |
| `GITHUB_REPO` | Optional; defaults to `rizwandigitaltribe-byte/carrier-snapshot` |

Create the PAT at GitHub → Settings → Developer settings → *Fine-grained
tokens* → Repository access: only `carrier-snapshot` → Permissions → Actions:
**Read and write**. Without it the buttons are disabled and the page says so;
everything else on the page still works.

### Token scope guard

The console inspects the token prefix and shows a **security note** on the sync
section when it is not a fine-grained PAT:

| Prefix | Kind | What it can do |
|---|---|---|
| `github_pat_…` | fine-grained PAT | only the chosen repository (recommended) |
| `ghp_…` | classic PAT | every repo the account can write |
| `gho_…`, `ghu_…`, `ghs_…` | OAuth / CLI / server token | every repo the account can reach; expires when that session is revoked |

A `gho_` token works for dispatching, but it is tied to the `gh` CLI login: if
that login is rotated or revoked the console breaks, and the token is far broader
than needed. Replace it with a fine-grained token and update the env var — no
code change required.


The four jobs mirror `.github/workflows`:

| Job | Workflow | Schedule |
|---|---|---|
| Delta sync | `sync-carrier-index-delta.yml` | Daily 13:00 UTC |
| Full refresh — active | `sync-carrier-index.yml` | Wednesdays 13:00 UTC |
| Full refresh — inactive | `sync-carrier-inactive.yml` | Wednesdays 15:00 UTC |
| Filter backfill | `backfill-carrier-filters.yml` | Daily 14:00 UTC |

GitHub's `carrier-index-sync` concurrency group already serialises them, and the
console disables the buttons while a run is queued or in progress.

## Database objects

`db/migrations/005_admin.sql` adds:

- `admin_actions` — who triggered what, when, and the outcome (errors included).
- `census_health_checks` — one row per "Probe census now", so the card can show
  the last result without spending a census request on every page view.

Apply with `node --env-file=.env.local scripts/migrate.mjs`.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `GitHub API 403: Resource not accessible by personal access token` | The fine-grained PAT lists no repository, or **Actions** is set to *Read* | Token → Repository access: **Only select repositories → carrier-snapshot**; Permissions → **Actions: Read and write** (Metadata: Read is implied). The console prints the same hint and a capability line under *Scheduled syncs* (`repo not visible` / `actions not readable`) |
| `GitHub 404 for … - the token cannot see that repository` | Repo missing from the token's selected repositories, or the fork was renamed | Re-select the repository on the token |
| Buttons disabled, "dispatch token missing" | `GITHUB_DISPATCH_TOKEN` unset in that deployment | Add it to Vercel (Production) and redeploy |
| Security note about `gho_` / `ghp_` | Token is an OAuth or classic PAT | Replace with a fine-grained PAT (above) |

Granting the permission on an existing token takes effect immediately — no
redeploy is needed, because the token itself is unchanged. Replacing the token
*does* need a redeploy so the new value is loaded.


Remove the email from `ADMIN_EMAILS` (or unset it) and redeploy. No user data is
stored by the console itself; the audit trail stays in `admin_actions`.

## Analytics (next phase)

`@vercel/analytics` is installed and records page views, but the Hobby plan keeps
only a **1-month** reporting window (50k events/month). To keep history longer
without upgrading, snapshot the Vercel Web Analytics API
(`/v1/query/web-analytics/visits/aggregate`) into this database on a schedule, or
add a first-party counter. The console has a placeholder section for whichever we
choose.
