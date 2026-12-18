import { query } from '@/lib/db';
import {
  carrierIndexRuns,
  carrierIndexStats,
  filterIndexStatus,
  inactiveIndexRuns,
  inactiveIndexStats,
  inactiveIndexStatus,
  type CarrierIndexStats,
  type FilterIndexStatus,
  type InactiveIndexStatus,
  type SyncRun,
} from '@/lib/carrier-index';
import { asSodaError, sodaCooldown, sodaJson } from '@/lib/soda';
import { DATA_HUB, censusResource } from '@/lib/dot-api';

/** The jobs the console can trigger, mirroring .github/workflows. */
export interface AdminJob {
  id: string;
  label: string;
  workflow: string;
  schedule: string;
  description: string;
}

export const ADMIN_JOBS: AdminJob[] = [
  {
    id: 'delta',
    label: 'Delta sync',
    workflow: 'sync-carrier-index-delta.yml',
    schedule: 'Daily 13:00 UTC',
    description: 'Carriers added in the last 30 days into the active store.',
  },
  {
    id: 'full-active',
    label: 'Full refresh — active',
    workflow: 'sync-carrier-index.yml',
    schedule: 'Wednesdays 13:00 UTC',
    description: 'Re-reads every DOT-active carrier; resumable across runs.',
  },
  {
    id: 'full-inactive',
    label: 'Full refresh — inactive',
    workflow: 'sync-carrier-inactive.yml',
    schedule: 'Wednesdays 15:00 UTC',
    description: 'Re-reads every DOT-inactive carrier.',
  },
  {
    id: 'backfill-filters',
    label: 'Filter backfill',
    workflow: 'backfill-carrier-filters.yml',
    schedule: 'Daily 14:00 UTC',
    description: 'Fills any missing advanced-filter column; idempotent.',
  },
];

export interface CensusCheck {
  ok: boolean;
  status: number | null;
  latencyMs: number | null;
  message: string | null;
  checkedAt: string;
}

export interface HealthSnapshot {
  active: CarrierIndexStats | null;
  activeFilters: FilterIndexStatus;
  inactive: (CarrierIndexStats & { ready: boolean; completedAt: string | null }) | null;
  inactiveComplete: InactiveIndexStatus;
  cooldown: { secondsLeft: number; status: number; message: string } | null;
  censusHost: string;
  lastCheck: CensusCheck | null;
  activeRuns: SyncRun[];
  inactiveRuns: SyncRun[];
  env: {
    searchIndexEnabled: boolean;
    activeStoreConfigured: boolean;
    inactiveStoreConfigured: boolean;
    dispatchConfigured: boolean;
  };
}

export async function lastCensusCheck(): Promise<CensusCheck | null> {
  try {
    const rows = await query<{
      ok: boolean;
      status: number | null;
      latency_ms: number | null;
      message: string | null;
      checked_at: string;
    }>(
      `SELECT ok, status, latency_ms, message, checked_at
         FROM census_health_checks
        ORDER BY id DESC
        LIMIT 1`
    );
    const row = rows[0];
    if (!row) return null;
    return {
      ok: row.ok,
      status: row.status,
      latencyMs: row.latency_ms,
      message: row.message,
      checkedAt: new Date(row.checked_at).toISOString(),
    };
  } catch {
    return null;
  }
}

export async function healthSnapshot(): Promise<HealthSnapshot> {
  const [active, activeFilters, inactive, inactiveComplete, activeRuns, inactiveRuns, lastCheck] =
    await Promise.all([
      carrierIndexStats(),
      filterIndexStatus(),
      inactiveIndexStats(),
      inactiveIndexStatus(),
      carrierIndexRuns(15),
      inactiveIndexRuns(15),
      lastCensusCheck(),
    ]);

  return {
    active,
    activeFilters,
    inactive,
    inactiveComplete,
    cooldown: sodaCooldown(censusResource()),
    censusHost: DATA_HUB,
    lastCheck,
    activeRuns,
    inactiveRuns,
    env: {
      searchIndexEnabled: process.env.SEARCH_INDEX_ENABLED === 'true',
      activeStoreConfigured: Boolean(process.env.CARRIER_INDEX_DATABASE_URL),
      inactiveStoreConfigured: Boolean(process.env.CARRIER_INACTIVE_DATABASE_URL),
      dispatchConfigured: Boolean(process.env.GITHUB_DISPATCH_TOKEN),
    },
  };
}

/** One live census request, recorded so the page can show the last result. */
export async function probeCensus(): Promise<CensusCheck> {
  const started = Date.now();
  try {
    await sodaJson<unknown[]>(
      censusResource(),
      { $limit: '1', $select: 'dot_number' },
      { attempts: 1, timeoutMs: 6000, ignoreCooldown: true }
    );
    const latencyMs = Date.now() - started;
    const message = `Census responded from ${DATA_HUB}`;
    await query(
      `INSERT INTO census_health_checks (ok, status, latency_ms, message) VALUES (true, 200, $1, $2)`,
      [latencyMs, message]
    );
    return { ok: true, status: 200, latencyMs, message, checkedAt: new Date().toISOString() };
  } catch (error) {
    const err = asSodaError(error);
    const latencyMs = Date.now() - started;
    await query(
      `INSERT INTO census_health_checks (ok, status, latency_ms, message) VALUES (false, $1, $2, $3)`,
      [err.status || null, latencyMs, err.message]
    ).catch(() => undefined);
    return {
      ok: false,
      status: err.status || null,
      latencyMs,
      message: err.message,
      checkedAt: new Date().toISOString(),
    };
  }
}

export interface AppUser {
  id: string;
  email: string;
  name: string | null;
  role: string | null;
  banned: boolean | null;
  createdAt: string;
  lastSessionAt: string | null;
  watchCount: number;
}

export interface AppUserStats {
  total: number;
  last30d: number;
  withWatchlist: number;
  activeSessions: number;
}

/**
 * Signed-up users. Neon Auth (Managed Better Auth) stores them in the
 * `neon_auth` schema of this same database, queryable with SQL.
 */
export async function appUsers(limit = 300): Promise<AppUser[]> {
  try {
    const rows = await query<{
      id: string;
      email: string;
      name: string | null;
      role: string | null;
      banned: boolean | null;
      created_at: string;
      last_session_at: string | null;
      watch_count: number;
    }>(
      `SELECT u.id,
              u.email,
              u.name,
              u.role,
              u.banned,
              u."createdAt" AS created_at,
              (SELECT max(s."createdAt") FROM neon_auth.session s WHERE s."userId" = u.id) AS last_session_at,
              (SELECT count(*)::int FROM watches w WHERE w.user_id = u.id::text) AS watch_count
         FROM neon_auth."user" u
        ORDER BY u."createdAt" DESC
        LIMIT $1`,
      [limit]
    );
    return rows.map((row) => ({
      id: row.id,
      email: row.email,
      name: row.name,
      role: row.role,
      banned: row.banned,
      createdAt: new Date(row.created_at).toISOString(),
      lastSessionAt: row.last_session_at ? new Date(row.last_session_at).toISOString() : null,
      watchCount: Number(row.watch_count) || 0,
    }));
  } catch {
    return [];
  }
}

export async function appUserStats(): Promise<AppUserStats | null> {
  try {
    const rows = await query<{
      total: number;
      last30d: number;
      with_watchlist: number;
      active_sessions: number;
    }>(
      `SELECT (SELECT count(*)::int FROM neon_auth."user") AS total,
              (SELECT count(*)::int FROM neon_auth."user" WHERE "createdAt" > now() - interval '30 days') AS last30d,
              (SELECT count(DISTINCT user_id)::int FROM watches) AS with_watchlist,
              (SELECT count(*)::int FROM neon_auth.session WHERE "expiresAt" > now()) AS active_sessions`
    );
    const row = rows[0];
    if (!row) return null;
    return {
      total: Number(row.total) || 0,
      last30d: Number(row.last30d) || 0,
      withWatchlist: Number(row.with_watchlist) || 0,
      activeSessions: Number(row.active_sessions) || 0,
    };
  } catch {
    return null;
  }
}

export interface AdminAction {
  id: number;
  email: string;
  action: string;
  target: string | null;
  status: string;
  detail: string | null;
  createdAt: string;
}

export async function recentAdminActions(limit = 20): Promise<AdminAction[]> {
  try {
    const rows = await query<{
      id: string;
      user_email: string;
      action: string;
      target: string | null;
      status: string;
      detail: string | null;
      created_at: string;
    }>(
      `SELECT id, user_email, action, target, status, detail, created_at
         FROM admin_actions
        ORDER BY id DESC
        LIMIT $1`,
      [limit]
    );
    return rows.map((row) => ({
      id: Number(row.id),
      email: row.user_email,
      action: row.action,
      target: row.target,
      status: row.status,
      detail: row.detail,
      createdAt: new Date(row.created_at).toISOString(),
    }));
  } catch {
    return [];
  }
}

export async function recordAdminAction(input: {
  email: string;
  action: string;
  target?: string | null;
  status: 'ok' | 'error';
  detail?: string | null;
}): Promise<void> {
  await query(
    `INSERT INTO admin_actions (user_email, action, target, status, detail)
     VALUES ($1, $2, $3, $4, $5)`,
    [input.email, input.action, input.target ?? null, input.status, input.detail ?? null]
  ).catch(() => undefined);
}

