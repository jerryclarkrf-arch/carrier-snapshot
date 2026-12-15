import { NextResponse } from 'next/server';
import { asSodaError, sodaCooldown, sodaJson } from '@/lib/soda';
import { DATA_HUB, censusResource } from '@/lib/dot-api';

export const dynamic = 'force-dynamic';

const CENSUS = censusResource();

/**
 * "Is the FMCSA census feed alive?" probe. Open this in a browser: a 429 or
 * timeout here means the throttling is upstream at the DOT Data Hub, not
 * something a new deploy can fix.
 *
 * `az4n-8mr2` is a *federated* dataset (flags: federated,
 * internalToPublicFederatedView), so Socrata proxies each query to FMCSA's own
 * server. App tokens raise Socrata's own limits but cannot help there, which is
 * why `tokenConfigured: true` can still sit next to `upstreamStatus: 429`.
 *
 * The probe bypasses the cooldown gate so it always reports the live state.
 */
export async function GET() {
  const started = Date.now();
  const tokenConfigured = Boolean(process.env.DOT_APP_TOKEN);
  try {
    const rows = await sodaJson<unknown[]>(
      CENSUS,
      { $limit: '1', $select: 'dot_number' },
      { attempts: 1, timeoutMs: 6000, ignoreCooldown: true }
    );
    return NextResponse.json({
      ok: true,
      ms: Date.now() - started,
      tokenConfigured,
      host: DATA_HUB,
      rows: Array.isArray(rows) ? rows.length : 0,
      cooldown: sodaCooldown(CENSUS),
    });
  } catch (e) {
    const err = asSodaError(e);
    return NextResponse.json({
      ok: false,
      ms: Date.now() - started,
      tokenConfigured,
      host: DATA_HUB,
      upstreamStatus: err.status,
      retryable: err.retryable,
      requestId: err.requestId,
      message: err.message,
      cooldown: sodaCooldown(CENSUS),
    });
  }
}
