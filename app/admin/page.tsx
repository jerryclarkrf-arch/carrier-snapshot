import Link from 'next/link';
import { requireAdminPage } from '@/lib/admin/auth';
import {
  ADMIN_JOBS,
  appUserStats,
  appUsers,
  healthSnapshot,
  recentAdminActions,
} from '@/lib/admin/data';
import { activeRuns, checkToken, githubConfig, listWorkflowRuns } from '@/lib/admin/github';
import { probeCensusAction, triggerSync } from './actions';

export const dynamic = 'force-dynamic';

const fmt = (iso: string | null | undefined) =>
  iso ? `${new Date(iso).toISOString().replace('T', ' ').slice(0, 16)}Z` : 'â€”';

const elapsed = (start: string, end: string | null) => {
  if (!end) return 'running';
  const seconds = Math.max(0, Math.round((Date.parse(end) - Date.parse(start)) / 1000));
  return seconds < 90 ? `${seconds}s` : `${Math.round(seconds / 60)}m`;
};

const mb = (value: string | null | undefined) => {
  const parsed = Number((value || '').replace(/[^\d.]/g, ''));
  return Number.isFinite(parsed) ? parsed : null;
};

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="border border-ink/15 bg-white px-3 py-2">
      <p className="font-mono text-[10px] uppercase tracking-[0.1em] text-steel">{label}</p>
      <p className="mt-1 font-display text-xl font-semibold leading-none">{value}</p>
      {hint && <p className="mt-1 text-[11px] leading-4 text-steel">{hint}</p>}
    </div>
  );
}

function Tag({ tone, children }: { tone: 'ok' | 'warn' | 'bad' | 'muted'; children: React.ReactNode }) {
  const styles = {
    ok: 'border-emerald-700 bg-emerald-50 text-emerald-800',
    warn: 'border-amber-600 bg-amber-50 text-amber-800',
    bad: 'border-alert bg-alert/5 text-alert',
    muted: 'border-ink/20 bg-white text-steel',
  } as const;
  return (
    <span className={`border px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-[0.08em] ${styles[tone]}`}>
      {children}
    </span>
  );
}

export default async function AdminPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireAdminPage();
  const params = await searchParams;
  const result = typeof params.result === 'string' ? params.result : null;
  const message = typeof params.message === 'string' ? params.message : null;

  const [health, users, userStats, actions, ghRuns, tokenCheck] = await Promise.all([
    healthSnapshot(),
    appUsers(150),
    appUserStats(),
    recentAdminActions(12),
    listWorkflowRuns(12),
    checkToken(),
  ]);

  const config = githubConfig();
  const analyticsConfigured = Boolean(process.env.NEXT_PUBLIC_POSTHOG_KEY);
  const running = activeRuns(ghRuns);
  const runs = [
    ...health.activeRuns.map((run) => ({ ...run, store: 'active' as const })),
    ...health.inactiveRuns.map((run) => ({ ...run, store: 'inactive' as const })),
  ].sort((a, b) => b.startedAt.localeCompare(a.startedAt));

  const activeMb = mb(health.active?.size);
  const dbBar = activeMb ? Math.min(100, Math.round((activeMb / 850) * 100)) : 0;

  return (
    <main className="mx-auto max-w-7xl px-4 py-6 sm:px-6 lg:py-8">
      <div className="flex flex-wrap items-end justify-between gap-3 border-b-2 border-ink pb-3">
        <div>
          <p className="font-mono text-[10px] uppercase tracking-[0.16em] text-steel">Operations</p>
          <h1 className="mt-1 font-display text-4xl font-semibold leading-[0.95]">Carrier data health</h1>
          <p className="mt-1 text-sm text-steel">
            Live census priority, local stores, scheduled syncs and signed-up users.
          </p>
        </div>
        <Link href="/admin" className="btn btn-secondary">Refresh</Link>
      </div>

      {result && message && (
        <div
          role="status"
          className={`mt-3 border px-3 py-2 text-sm leading-5 ${
            result === 'ok' ? 'border-emerald-700 bg-emerald-50 text-emerald-900' : 'border-alert bg-alert/5 text-alert'
          }`}
        >
          {message}
        </div>
      )}

      <section aria-labelledby="health" className="mt-6">
        <h2 id="health" className="font-mono text-[10px] uppercase tracking-[0.16em] text-steel">
          Stores &amp; census
        </h2>
        <div className="mt-2 grid gap-3 lg:grid-cols-3">
          <div className="border-2 border-ink bg-white p-4">
            <div className="flex items-start justify-between gap-2">
              <h3 className="font-display text-xl font-semibold leading-tight">Active index</h3>
              <Tag tone={health.env.activeStoreConfigured ? 'ok' : 'bad'}>
                {health.env.activeStoreConfigured ? 'configured' : 'no url'}
              </Tag>
            </div>
            <div className="mt-3 grid grid-cols-2 gap-2">
              <Stat label="Carriers" value={(health.active?.rows ?? 0).toLocaleString()} />
              <Stat label="Database" value={health.active?.size ?? 'â€”'} />
              <Stat label="Last sync" value={fmt(health.active?.lastSync)} />
              <Stat
                label="Filter columns"
                value={health.activeFilters.ready ? 'ready' : 'loading'}
                hint={health.activeFilters.progress ?? undefined}
              />
            </div>
            <div className="mt-3">
              <div className="h-2 w-full border border-ink/20 bg-white">
                <div className="h-full bg-ink" style={{ width: `${dbBar}%` }} />
              </div>
              <p className="mt-1 font-mono text-[10px] uppercase tracking-[0.08em] text-steel">
                {activeMb ?? 0} MB of ~850 MB budget
              </p>
            </div>
          </div>

          <div className="border-2 border-ink bg-white p-4">
            <div className="flex items-start justify-between gap-2">
              <h3 className="font-display text-xl font-semibold leading-tight">Inactive index</h3>
              <Tag tone={health.env.inactiveStoreConfigured ? 'ok' : 'bad'}>
                {health.env.inactiveStoreConfigured ? 'configured' : 'no url'}
              </Tag>
            </div>
            <div className="mt-3 grid grid-cols-2 gap-2">
              <Stat label="Carriers" value={(health.inactive?.rows ?? 0).toLocaleString()} />
              <Stat label="Database" value={health.inactive?.size ?? 'â€”'} />
              <Stat label="Last sync" value={fmt(health.inactive?.lastSync)} />
              <Stat label="Full pass" value={health.inactiveComplete.ready ? 'complete' : 'partial'} />
            </div>
            <p className="mt-3 text-[11px] leading-5 text-steel">
              DOT-inactive carriers live in a separate Neon project; search them with the
              &ldquo;DOT record status&rdquo; filter on the Advanced page.
            </p>
          </div>

          <div className="border-2 border-ink bg-white p-4">
            <div className="flex items-start justify-between gap-2">
              <h3 className="font-display text-xl font-semibold leading-tight">Live census</h3>
              <Tag
                tone={
                  health.cooldown ? 'warn' : health.lastCheck?.ok ? 'ok' : health.lastCheck ? 'bad' : 'muted'
                }
              >
                {health.cooldown
                  ? `cooldown ${health.cooldown.secondsLeft}s`
                  : health.lastCheck?.ok
                    ? 'ok'
                    : health.lastCheck
                      ? `http ${health.lastCheck.status ?? '?'}`
                      : 'not probed'}
              </Tag>
            </div>
            <div className="mt-3 grid grid-cols-2 gap-2">
              <Stat label="Host" value="datahub" hint={health.censusHost.replace('https://', '')} />
              <Stat
                label="Last probe"
                value={health.lastCheck ? `${health.lastCheck.latencyMs ?? '?'} ms` : 'â€”'}
                hint={health.lastCheck ? fmt(health.lastCheck.checkedAt) : undefined}
              />
            </div>
            <p className="mt-3 text-[11px] leading-5 text-steel">
              Search asks the census first and falls back to the index. A probe spends one census
              request, so it stays manual.
            </p>
            <form action={probeCensusAction} className="mt-3">
              <button type="submit" className="btn btn-secondary w-full">
                Probe census now
              </button>
            </form>
          </div>
        </div>
      </section>

      <section aria-labelledby="syncs" className="mt-8">
        <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-ink/15 pb-2">
          <h2 id="syncs" className="font-mono text-[10px] uppercase tracking-[0.16em] text-steel">
            Scheduled syncs
          </h2>
          <p className="font-mono text-[10px] uppercase tracking-[0.08em] text-steel">
            {config.repo} Â· {config.configured ? 'dispatch enabled' : 'dispatch token missing'}
          </p>
        </div>
        <div className="mt-2 grid gap-3 md:grid-cols-2 xl:grid-cols-4">
          {ADMIN_JOBS.map((job) => (
            <form key={job.id} action={triggerSync} className="border-2 border-ink bg-white p-4">
              <input type="hidden" name="job" value={job.id} />
              <div className="flex items-start justify-between gap-2">
                <h3 className="font-display text-lg font-semibold leading-tight">{job.label}</h3>
                <Tag tone="muted">{job.schedule}</Tag>
              </div>
              <p className="mt-1 min-h-10 text-[11px] leading-5 text-steel">{job.description}</p>
              <button
                type="submit"
                disabled={!config.configured || running.length > 0}
                className="btn btn-primary mt-3 w-full"
              >
                {running.length > 0 ? 'A run is activeâ€¦' : 'Run now'}
              </button>
            </form>
          ))}
        </div>
        {!config.configured && (
          <p className="mt-2 text-xs leading-5 text-alert">
            Manual runs are disabled: add <code className="font-mono">GITHUB_DISPATCH_TOKEN</code>{' '}
            (fine-grained PAT with Actions: write on {config.repo}) to the environment.
          </p>
        )}
        {config.configured && config.kind !== 'fine-grained' && (
          <p className="mt-2 border border-amber-600 bg-amber-50 px-3 py-2 text-xs leading-5 text-amber-900">
            <span className="font-semibold">Security note:</span>{' '}
            {config.kind === 'oauth'
              ? 'GITHUB_DISPATCH_TOKEN is a gh CLI OAuth token (gho_…). It works, but it grants write access to every repository your account can reach.'
              : config.kind === 'classic'
                ? 'GITHUB_DISPATCH_TOKEN is a classic PAT (ghp_…), which grants repo-wide write access.'
                : 'GITHUB_DISPATCH_TOKEN has an unrecognised format; verify its scope.'}{' '}
            Replace it with a fine-grained token: repository access <em>only</em> {config.repo},
            permissions <em>Actions: Read and write</em> + <em>Metadata: Read</em>.
          </p>
        )}
        {config.configured && (
          <p className="mt-2 font-mono text-[10px] uppercase tracking-[0.08em] text-steel">
            token {tokenCheck.kind} · repo {tokenCheck.repoVisible ? 'visible' : 'not visible'} ·
            actions {tokenCheck.actionsReadable ? 'readable' : 'not readable'}
          </p>
        )}
        {tokenCheck.problems.length > 0 && (
          <ul className="mt-1 space-y-1">
            {tokenCheck.problems.map((problem) => (
              <li key={problem} className="text-[11px] leading-5 text-alert">
                {problem}
              </li>
            ))}
          </ul>
        )}
        {running.length > 0 && (
          <p className="mt-2 text-xs leading-5 text-steel">
            Active now:{' '}
            {running
              .map((run) => `${run.name} (${run.status})`)
              .join(', ')}
          </p>
        )}
      </section>

      <section aria-labelledby="history" className="mt-8">
        <h2 id="history" className="font-mono text-[10px] uppercase tracking-[0.16em] text-steel">
          Run history â€” local stores
        </h2>
        <div className="mt-2 overflow-x-auto border-2 border-ink bg-white">
          <table className="w-full min-w-[760px] text-left text-sm">
            <thead className="border-b border-ink/20 bg-paper/60">
              <tr className="font-mono text-[10px] uppercase tracking-[0.08em] text-steel">
                <th className="px-3 py-2">Started</th>
                <th className="px-3 py-2">Store</th>
                <th className="px-3 py-2">Mode</th>
                <th className="px-3 py-2 text-right">Rows</th>
                <th className="px-3 py-2 text-right">Duration</th>
                <th className="px-3 py-2">Status</th>
              </tr>
            </thead>
            <tbody>
              {runs.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-3 py-6 text-center text-steel">
                    No sync runs recorded yet.
                  </td>
                </tr>
              )}
              {runs.slice(0, 20).map((run) => (
                <tr key={`${run.store}-${run.id}`} className="border-b border-ink/10 last:border-b-0">
                  <td className="px-3 py-2 font-mono text-[11px]">{fmt(run.startedAt)}</td>
                  <td className="px-3 py-2">{run.store}</td>
                  <td className="px-3 py-2 text-[12px] text-steel">{run.message ?? 'â€”'}</td>
                  <td className="px-3 py-2 text-right font-mono text-[11px]">
                    {run.rowsLoaded === null ? 'â€”' : run.rowsLoaded.toLocaleString()}
                  </td>
                  <td className="px-3 py-2 text-right font-mono text-[11px]">
                    {elapsed(run.startedAt, run.finishedAt)}
                  </td>
                  <td className="px-3 py-2">
                    <Tag tone={run.status === 'ok' ? 'ok' : run.status === 'running' ? 'warn' : 'bad'}>
                      {run.status}
                    </Tag>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <h3 className="mt-4 font-mono text-[10px] uppercase tracking-[0.16em] text-steel">
          GitHub Actions â€” latest runs
        </h3>
        <div className="mt-2 overflow-x-auto border-2 border-ink bg-white">
          <table className="w-full min-w-[760px] text-left text-sm">
            <thead className="border-b border-ink/20 bg-paper/60">
              <tr className="font-mono text-[10px] uppercase tracking-[0.08em] text-steel">
                <th className="px-3 py-2">Created</th>
                <th className="px-3 py-2">Workflow</th>
                <th className="px-3 py-2">Event</th>
                <th className="px-3 py-2">Status</th>
                <th className="px-3 py-2" />
              </tr>
            </thead>
            <tbody>
              {ghRuns.length === 0 && (
                <tr>
                  <td colSpan={5} className="px-3 py-6 text-center text-steel">
                    {config.configured ? 'No runs found.' : 'Set GITHUB_DISPATCH_TOKEN to read run history.'}
                  </td>
                </tr>
              )}
              {ghRuns.map((run) => (
                <tr key={run.id} className="border-b border-ink/10 last:border-b-0">
                  <td className="px-3 py-2 font-mono text-[11px]">{fmt(run.createdAt)}</td>
                  <td className="px-3 py-2">{run.name}</td>
                  <td className="px-3 py-2 font-mono text-[11px] text-steel">{run.event}</td>
                  <td className="px-3 py-2">
                    <Tag
                      tone={
                        run.status !== 'completed'
                          ? 'warn'
                          : run.conclusion === 'success'

                            ? 'ok'
                            : 'bad'
                      }
                    >
                      {run.status === 'completed' ? (run.conclusion ?? 'done') : run.status}
                    </Tag>
                  </td>
                  <td className="px-3 py-2 text-right">
                    <a href={run.url} className="font-mono text-[10px] uppercase tracking-[0.08em] underline" target="_blank" rel="noreferrer">
                      Open
                    </a>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section aria-labelledby="users" className="mt-8">
        <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-ink/15 pb-2">
          <h2 id="users" className="font-mono text-[10px] uppercase tracking-[0.16em] text-steel">
            Signed-up users
          </h2>
          <p className="font-mono text-[10px] uppercase tracking-[0.08em] text-steel">
            {userStats
              ? `${userStats.total} total · ${userStats.last30d} new (30d) · ${userStats.withWatchlist} with a watchlist · ${userStats.activeSessions} live sessions`
              : 'user table unavailable'}
          </p>
        </div>
        <div className="mt-2 overflow-x-auto border-2 border-ink bg-white">
          <table className="w-full min-w-[720px] text-left text-sm">
            <thead className="border-b border-ink/20 bg-paper/60">
              <tr className="font-mono text-[10px] uppercase tracking-[0.08em] text-steel">
                <th className="px-3 py-2">Email</th>
                <th className="px-3 py-2">Name</th>
                <th className="px-3 py-2">Signed up</th>
                <th className="px-3 py-2">Last session</th>
                <th className="px-3 py-2 text-right">Watchlist</th>
              </tr>
            </thead>
            <tbody>
              {users.length === 0 && (
                <tr>
                  <td colSpan={5} className="px-3 py-6 text-center text-steel">
                    No users found — is the app database configured for this environment?
                  </td>
                </tr>
              )}
              {users.slice(0, 50).map((user) => (
                <tr key={user.id} className="border-b border-ink/10 last:border-b-0">
                  <td className="px-3 py-2 font-mono text-[12px]">{user.email}</td>
                  <td className="px-3 py-2 text-steel">{user.name ?? '—'}</td>
                  <td className="px-3 py-2 font-mono text-[11px]">{fmt(user.createdAt)}</td>
                  <td className="px-3 py-2 font-mono text-[11px]">
                    {user.lastSessionAt ? fmt(user.lastSessionAt) : 'never'}
                  </td>
                  <td className="px-3 py-2 text-right font-mono text-[11px]">{user.watchCount}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {users.length > 50 && (
          <p className="mt-1 text-[11px] text-steel">
            Showing the 50 most recent of {users.length.toLocaleString()} loaded.
          </p>
        )}
      </section>

      <section aria-labelledby="audit" className="mt-8">
        <h2 id="audit" className="font-mono text-[10px] uppercase tracking-[0.16em] text-steel">
          Admin actions
        </h2>
        <ul className="mt-2 divide-y divide-ink/10 border-2 border-ink bg-white">
          {actions.length === 0 && (
            <li className="px-3 py-4 text-sm text-steel">No manual actions recorded yet.</li>
          )}
          {actions.map((action) => (
            <li key={action.id} className="flex flex-wrap items-baseline gap-2 px-3 py-2 text-sm">
              <span className="font-mono text-[11px]">{fmt(action.createdAt)}</span>
              <Tag tone={action.status === 'ok' ? 'ok' : 'bad'}>{action.status}</Tag>
              <span className="font-medium">{action.action}</span>
              <span className="text-steel">{action.target}</span>
              <span className="ml-auto max-w-[46ch] truncate text-[11px] text-steel">
                {action.detail}
              </span>
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="analytics" className="mt-8 border-2 border-ink bg-white p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="analytics" className="font-mono text-[10px] uppercase tracking-[0.16em] text-steel">
            Analytics
          </h2>
          <Tag tone={analyticsConfigured ? 'ok' : 'warn'}>
            {analyticsConfigured ? 'posthog connected' : 'awaiting key'}
          </Tag>
        </div>
        <p className="mt-1 max-w-3xl text-[12px] leading-5 text-steel">
          PostHog Cloud free tier: 1M events/month, 5,000 session recordings, 1-year retention.
          Pageviews are captured plus one <code className="font-mono">carrier_search</code> event per
          search (surface, source and a bucketed result count — never the query itself).{' '}
          <strong>/admin</strong>, <strong>/auth</strong> and <strong>/account</strong> are excluded
          from capture and from recordings.
        </p>
        {!analyticsConfigured && (
          <p className="mt-2 text-[12px] leading-5 text-alert">
            Set <code className="font-mono">NEXT_PUBLIC_POSTHOG_KEY</code> (PostHog → Project
            settings → Project API key, <code className="font-mono">phc_…</code>) and redeploy.
          </p>
        )}
        <a
          href="https://us.posthog.com"
          target="_blank"
          rel="noreferrer"
          className="mt-2 inline-block font-mono text-[10px] uppercase tracking-[0.08em] underline"
        >
          Open PostHog →
        </a>
      </section>

      <footer className="mt-10 flex flex-wrap items-center gap-3 border-t border-ink/15 pt-3 font-mono text-[10px] uppercase tracking-[0.08em] text-steel">
        <span>FMCSA census · carrier index (active + inactive) · SAFER fallback</span>
        <Link href="/api/health/index" className="underline">
          Raw health JSON
        </Link>
      </footer>
    </main>
  );
}

