import { NextResponse } from 'next/server';
import {
  carrierIndexStats,
  filterIndexStatus,
  inactiveIndexStats,
  isCarrierIndexEnabled,
} from '@/lib/carrier-index';

export const dynamic = 'force-dynamic';

/**
 * Progress of the local carrier indexes. Open in a browser:
 * `active.rows` should approach ~2.24 M DOT-active carriers and `inactive.rows`
 * ~2.3 M DOT-inactive carriers; `lastSync` comes from each project's sync_runs
 * table and `enabled` reflects SEARCH_INDEX_ENABLED.
 *
 * `filterColumns.ready` only turns true after
 * `npm run backfill:carrier-filters` has filled the Advanced-search columns;
 * until then those filters are refused instead of returning empty results.
 */
export async function GET() {
  const [stats, filters, inactive] = await Promise.all([
    carrierIndexStats(),
    filterIndexStatus(),
    inactiveIndexStats(),
  ]);
  return NextResponse.json({
    configured: Boolean(process.env.CARRIER_INDEX_DATABASE_URL),
    enabled: isCarrierIndexEnabled(),
    rows: stats?.rows ?? null,
    size: stats?.size ?? null,
    lastSync: stats?.lastSync ?? null,
    filterColumns: filters,
    inactive: {
      configured: Boolean(process.env.CARRIER_INACTIVE_DATABASE_URL),
      rows: inactive?.rows ?? null,
      size: inactive?.size ?? null,
      lastSync: inactive?.lastSync ?? null,
      complete: inactive?.ready ?? false,
      completedAt: inactive?.completedAt ?? null,
    },
  });
}
