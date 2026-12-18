/**
 * DOT open-data endpoints (Socrata).
 *
 * `data.transportation.gov` is being retired: its responses carry
 * `Deprecation: @1791331200` and `Sunset: Tue, 22 Dec 2026 00:00:00 GMT`, and
 * every dataset id is published authoritatively from
 * `datahub.transportation.gov` (that is the `domain`/`dataUri` in each dataset's
 * metadata, and the host the inspection routes have always used).
 *
 * The Company Census File (`az4n-8mr2`) is additionally rate-limited at the
 * source — HTTP 429 for hours, on both hosts, with or without an app token, from
 * any IP or country — so search never depends on it being readable. See
 * `lib/carrier-index.ts` and `docs/carrier-index.md`.
 */

export const DATA_HUB = 'https://datahub.transportation.gov';

/** Sunsets 2026-12-22; kept here so nothing silently drifts back to it. */
export const DATA_PORTAL = 'https://data.transportation.gov';

export const CENSUS_ID = 'az4n-8mr2';

/** `https://datahub.transportation.gov/resource/<id>.json` */
export const dotResource = (id: string) => `${DATA_HUB}/resource/${id}.json`;

/** The FMCSA Company Census File. */
export const censusResource = () => dotResource(CENSUS_ID);
