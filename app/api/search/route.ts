import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@/lib/auth/server';
import { sodaJson, asSodaError, sodaCooldown } from '@/lib/soda';
import { fetchSaferSnapshot, searchSaferByName, type SaferCarrier } from '@/lib/safer';
import {
  CARGO_BIT,
  filterIndexStatus,
  hasCargo,
  inactiveIndexStatus,
  isCarrierIndexEnabled,
  isInactiveIndexEnabled,
  lookupCarrierIndexByNumber,
  lookupInactiveCarrierByNumber,
  searchCarrierIndexFiltered,
  searchInactiveCarriers,
  type CarrierIndexFilters,
  type CarrierIndexResult,
  type IndexedCarrier,
} from '@/lib/carrier-index';
import { censusResource } from '@/lib/dot-api';

export const dynamic = 'force-dynamic';
// The census feed can be slow while it is throttled; the retry loop needs room
// instead of being killed by the platform's default function timeout.
export const maxDuration = 30;

const CENSUS = censusResource();
// The census is refreshed daily, so holding results for an hour is safe and
// makes repeat lookups instant even while the feed is slow.
const CENSUS_TTL = 60 * 60 * 1000;
// Counts move slowly and are the most expensive query we issue, so keep them longer.
const COUNT_TTL = 6 * 60 * 60 * 1000;
// A DB fallback answer is reused briefly so the census is retried promptly once
// DOT's throttle window ends. (Census answers keep the 1 h CENSUS_TTL above.)
const FALLBACK_TTL = 60 * 1000;
// How long a search waits for the live census before answering from the DB. The
// circuit breaker in lib/soda.ts makes an already-throttled feed fail in ms, so
// this cap only applies to a feed that is slow rather than rejected.
const CENSUS_GRACE_MS = Math.max(1, Number(process.env.CENSUS_FIRST_TIMEOUT_MS || 2500));
const MAX_CACHE = 400;
// One attempt per query: a slow or throttled census is covered by SAFER instead
// of retrying, which would only add latency.
const SODA_EXACT = { attempts: 1, timeoutMs: 8000 };
const SODA_TEXT = { attempts: 1, timeoutMs: 15000 };
const cache = new Map<string, { ts: number; ttl: number; data: unknown }>();

type SearchOutcome = {
  payload?: Record<string, unknown>;
  error?: {
    message: string;
    status: number;
    retryable: boolean;
    retryAfter?: number;
    detail?: string;
  };
};

const inflight = new Map<string, Promise<SearchOutcome>>();

const MASK_PHONE = '(xxx) xxx-xxxx';
const MASK_EMAIL = 'xxx@xxx.xxx';
const MASK_NAME = 'XXXXX';

const CARGO_MAP: Record<string, string> = {
  'General Freight': 'crgo_genfreight',
  'Household Goods': 'crgo_household',
  'Metal (Sheets/Coils/Rolls)': 'crgo_metalsheet',
  'Motor Vehicles': 'crgo_motoveh',
  'Driveaway/Towaway': 'crgo_drivetow',
  'Logs/Poles/Beams/Lumber': 'crgo_logpole',
  'Building Materials': 'crgo_bldgmat',
  'Mobile Homes': 'crgo_mobilehome',
  'Machinery/Large Objects': 'crgo_machlrg',
  'Fresh Produce': 'crgo_produce',
  'Liquids/Gases': 'crgo_liqgas',
  'Intermodal Containers': 'crgo_intermodal',
  'Passengers': 'crgo_passengers',
  'Oilfield Equipment': 'crgo_oilfield',
  'Livestock': 'crgo_livestock',
  'Grain/Feed/Hay': 'crgo_grainfeed',
  'Coal/Coke': 'crgo_coalcoke',
  'Meat': 'crgo_meat',
  'Garbage/Refuse/Trash': 'crgo_garbage',
  'U.S. Mail': 'crgo_usmail',
  'Chemicals': 'crgo_chem',
  'Commodities Dry Bulk': 'crgo_drybulk',
  'Refrigerated Food': 'crgo_coldfood',
  'Beverages': 'crgo_beverages',
  'Paper Products': 'crgo_paperprod',
  'Utility': 'crgo_utility',
  'Farm Supplies': 'crgo_farmsupp',
  'Construction': 'crgo_construct',
  'Water-Well': 'crgo_waterwell',
};
const RATING_MAP: Record<string, string> = {
  Satisfactory: 'S',
  Conditional: 'C',
  Unsatisfactory: 'U',
};

type CarrierRecord = ReturnType<typeof mapCarrier> & { masked?: boolean; partial?: boolean };

function maskCarriers(results: CarrierRecord[]): CarrierRecord[] {
  return results.map((c) => ({
    ...c,
    masked: true,
    phone: c.phone ? MASK_PHONE : c.phone,
    email: c.email ? MASK_EMAIL : c.email,
    companyOfficer: c.companyOfficer ? MASK_NAME : c.companyOfficer,
  }));
}

function cached(key: string) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.ts < hit.ttl) return hit.data;
  if (hit) cache.delete(key);
  return null;
}

function remember(key: string, data: unknown, ttl = CENSUS_TTL) {
  if (cache.size >= MAX_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }
  cache.set(key, { ts: Date.now(), ttl, data });
}

const STATUS: Record<string, string> = { A: 'Active', I: 'Inactive', P: 'Pending' };
const ENTITY_TYPE: Record<string, string> = { MC: 'Motor Carrier', MX: 'Broker', FF: 'Freight Forwarder' };
const ENTITY_ORDER = ['Motor Carrier', 'Broker', 'Freight Forwarder'];
const esc = (s: string) => s.replace(/'/g, "''");
type Row = Record<string, unknown>;
const str = (r: Row, k: string) => {
  const v = r[k];
  return v === undefined || v === null ? undefined : String(v);
};
const num = (v: unknown) => (v !== undefined && v !== null && v !== '' ? Number(v) : null);

function entityTypesOf(r: Row): string[] {
  const found = [str(r, 'docket1prefix'), str(r, 'docket2prefix'), str(r, 'docket3prefix')]
    .map((p) => ENTITY_TYPE[(p || '').toUpperCase()])
    .filter((t): t is string => !!t);
  return ENTITY_ORDER.filter((t) => found.includes(t));
}

function fmtDate(v?: string | null) {
  if (!v) return null;
  const s = String(v).slice(0, 10).replace(/-/g, '');
  return s.length === 8 ? `${s.slice(4, 6)}/${s.slice(6, 8)}/${s.slice(0, 4)}` : v;
}

function mapCarrier(r: Row) {
  const prefix = str(r, 'docket1prefix') || '';
  const num1 = str(r, 'docket1') || '';
  const flag = (v: unknown) => v === 'Y' || v === 'X';
  const eTypes = entityTypesOf(r);
  return {
    usdot: (str(r, 'dot_number') || '').replace(/^0+/, '') || str(r, 'dot_number'),
    docketDigits: num1,
    docket: prefix && num1 ? `${prefix}${num1}` : num1 || null,
    legalName: str(r, 'legal_name') || null,
    dba: str(r, 'dba_name') || null,
    companyOfficer: str(r, 'company_officer_1') || null,
    entityType: eTypes[0] || null,
    entityTypes: eTypes,
    dotStatus: STATUS[(str(r, 'status_code') || '').toUpperCase()] || str(r, 'status_code') || 'Unknown',
    authStatus: STATUS[(str(r, 'docket1_status_code') || '').toUpperCase()] || str(r, 'docket1_status_code') || 'Unknown',
    authType: str(r, 'classdef') || null,
    phone: str(r, 'phone') || str(r, 'bus_telno') || null,
    email: str(r, 'email_address') || null,
    powerUnits: num(r.power_units) ?? num(r.owntract),
    drivers: num(r.total_drivers) ?? num(r.total_cdl),
    phy: { street: str(r, 'phy_street'), city: str(r, 'phy_city'), state: str(r, 'phy_state'), zip: str(r, 'phy_zip') },
    mail: { street: str(r, 'carrier_mailing_street'), city: str(r, 'carrier_mailing_city'), state: str(r, 'carrier_mailing_state'), zip: str(r, 'carrier_mailing_zip') },
    cargo: {
      'General Freight': flag(r.crgo_genfreight),
      'Fresh Produce': flag(r.crgo_freshprod),
      'Meat': flag(r.crgo_meat),
      'Refrigerated': flag(r.crgo_coldfood),
      'Hazmat': flag(r.hm_ind),
    },
    addDate: fmtDate(str(r, 'add_date')),
    mcs150: fmtDate(str(r, 'mcsipdate')),
  };
}

/** Maps a carrier-index row into the shape the card renders. */
function mapIndexedCarrier(row: IndexedCarrier): CarrierRecord {
  const prefix = (row.docket_prefix || '').toUpperCase();
  const entityType = ENTITY_TYPE[prefix] || null;
  return {
    usdot: String(row.dot_number),
    docketDigits: row.docket ? row.docket.replace(/\D/g, '') : '',
    docket: row.docket,
    legalName: row.legal_name,
    dba: row.dba_name,
    companyOfficer: row.company_officer_1,
    entityType,
    entityTypes: entityType ? [entityType] : [],
    dotStatus: STATUS[(row.status_code || '').toUpperCase()] || 'Unknown',
    authStatus: STATUS[(row.docket_status || '').toUpperCase()] || 'Unknown',
    authType: null,
    phone: row.phone,
    email: row.email,
    powerUnits: row.power_units,
    drivers: row.drivers,
    phy: { street: undefined, city: row.city || undefined, state: row.state || undefined, zip: undefined },
    mail: { street: undefined, city: undefined, state: undefined, zip: undefined },
    cargo: {
      'General Freight': hasCargo(row.cargo_flags, 'crgo_genfreight'),
      'Fresh Produce': hasCargo(row.cargo_flags, 'crgo_produce'),
      Meat: hasCargo(row.cargo_flags, 'crgo_meat'),
      Refrigerated: hasCargo(row.cargo_flags, 'crgo_coldfood'),
      Hazmat: hasCargo(row.cargo_flags, 'hm_ind'),
    },
    addDate: fmtDate(row.add_date),
    mcs150: fmtDate(row.mcs150_date),
    partial: true,
  };
}

export async function GET(req: NextRequest) {
  const p = new URL(req.url).searchParams;
  const limit = Math.min(parseInt(p.get('limit') || '50', 10) || 50, 50);
  const page = Math.max(parseInt(p.get('page') || '1', 10) || 1, 1);
  const offset = (page - 1) * limit;

  // Universal (simple page)
  const q = (p.get('q') || '').trim();
  // "Exact" means a plain USDOT / MC-FF-MX number: it maps to a single equality
  // lookup, so we can skip the expensive count(*) query and fall back to SAFER.
  const qStripped = q.replace(/[\s-]/g, '');
  const qMcMatch = qStripped.match(/^(MC|FF|MX)(\d+)$/i);
  const qDigits = qMcMatch ? qMcMatch[2] : qStripped.replace(/\D/g, '');
  const qIsExact = !!q && (/^\d{1,9}$/.test(qStripped) || !!qMcMatch);
  // A phone number is digits plus phone punctuation only, with ten or more
  // digits (the census and the index store the last ten as raw digits).
  // Without this, "(678) 690-0291" went to full-text search and never touched
  // the `phone` column that both stores can match on.
  const qPhoneDigits = q.replace(/\D/g, '');
  const qPhone =
    !qMcMatch && /^[\d\s()+.-]+$/.test(q) && qPhoneDigits.length >= 10
      ? qPhoneDigits.slice(-10)
      : '';
  // Cancels the census request when the search has already been answered from
  // the DB, so abandoned fetches do not pile up behind a throttled feed.
  const censusAbort = new AbortController();
  const sodaOpts = { ...(qIsExact ? SODA_EXACT : SODA_TEXT), signal: censusAbort.signal };
  // Discrete (advanced page)
  const fName = (p.get('name') || '').trim();
  const fDba = (p.get('dba') || '').trim();
  const fUsdot = (p.get('usdot') || '').trim().replace(/^0+/, '');
  const fMc = (p.get('mc') || '').trim().replace(/\D/g, '');
  const fDocket = (p.get('docket') || '').trim().replace(/\D/g, '') || fMc;
  const fDocketPrefix = (p.get('docketPrefix') || '').trim().toUpperCase();
  const fPhone = (p.get('phone') || '').trim().replace(/\D/g, '');
  const fCity = (p.get('city') || '').trim();
  const fZip = (p.get('zip') || '').trim();
  const fContact = (p.get('contact') || '').trim();
  // Shared filters. `state` is always the physical U.S. state; country is a
  // separate filter so CA means California (country=CA means Canada).
  const state = (p.get('state') || '').trim().toUpperCase();
  const countryParam = (p.get('country') || '').trim().toUpperCase();
  const country = countryParam === 'US' || countryParam === 'CA' || countryParam === 'MX' ? countryParam : '';
  const status = p.get('status') || 'all';
  // DOT status is separate from authority status: `status` filters the docket,
  // `dotStatus` picks which store answers (active project vs inactive project).
  const dotStatusParam = (p.get('dotStatus') || '').trim().toLowerCase();
  const dotStatus =
    dotStatusParam === 'inactive' || dotStatusParam === 'any' ? dotStatusParam : 'active';
  const addedFrom = (p.get('addedFrom') || '').trim();
  const addedTo = (p.get('addedTo') || '').trim();
  // BrokerSnapshot-style advanced filters
  const authorityRoles = (p.getAll('authorityRoles') as string[])
    .map((r) => r.trim().toUpperCase())
    .filter((r) => r === 'MC' || r === 'MX' || r === 'FF');
  const authorityOp = p.get('authorityOp') === 'and' ? 'and' : 'or';
  const operation = (p.get('operation') || '').trim().toUpperCase();
  const cargo = (p.getAll('cargo') as string[]).filter((c) => CARGO_MAP[c]);
  const ratings = (p.getAll('rating') as string[]).map((r) => RATING_MAP[r]).filter(Boolean);
  const fleetSize = (p.getAll('fleetSize') as string[])
    .map((f) => f.trim().toUpperCase())
    .filter((f) => /^[A-Z]$/.test(f));
  const powerMin = parseInt(p.get('powerMin') || '', 10);
  const powerMax = parseInt(p.get('powerMax') || '', 10);
  const priorRevoked = p.get('priorRevoked') === 'true';
  const pendingAuthority = p.get('pendingAuthority') === 'true';

  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const badDate = (d: string) => {
    if (!d) return false;
    if (!DATE_RE.test(d)) return true;
    return isNaN(new Date(d + 'T00:00:00Z').getTime());
  };
  if (badDate(addedFrom) || badDate(addedTo)) {
    return NextResponse.json({ error: 'Added dates must be in YYYY-MM-DD format.' }, { status: 400 });
  }
  if (addedFrom && addedTo) {
    const from = new Date(addedFrom + 'T00:00:00Z').getTime();
    const to = new Date(addedTo + 'T00:00:00Z').getTime();
    if (to < from) {
      return NextResponse.json({ error: 'Added To must be on or after Added From.' }, { status: 400 });
    }
    if (to - from > 31 * 86400000) {
      return NextResponse.json({ error: 'Added date range cannot exceed one month (31 days).' }, { status: 400 });
    }
  }

  const hasDiscrete = !!(fName || fDba || fUsdot || fMc || fDocket || fDocketPrefix || fPhone || fCity || fZip || fContact || country ||
    authorityRoles.length || operation || cargo.length || ratings.length || fleetSize.length ||
    Number.isFinite(powerMin) || Number.isFinite(powerMax) || priorRevoked || pendingAuthority);
  const hasDates = !!(addedFrom || addedTo);
  if (!q && !hasDiscrete && !state && status === 'all' && dotStatus === 'active' && !hasDates) {
    return NextResponse.json({ error: 'Enter a search term or pick at least one filter.' }, { status: 400 });
  }

  const { data: session } = await auth.getSession();
  const loggedIn = !!session?.user;

  const cacheKey = JSON.stringify([q, fName, fDba, fUsdot, fMc, fDocket, fDocketPrefix, fPhone, fCity, fZip, fContact,
    [...authorityRoles].sort(), authorityOp, operation, [...cargo].sort(), [...ratings].sort(), [...fleetSize].sort(),
    powerMin, powerMax, priorRevoked, pendingAuthority, state, country, status, dotStatus, addedFrom, addedTo, limit, page, loggedIn]);
  const hit = cached(cacheKey) as Record<string, unknown> | null;
  if (hit) return NextResponse.json({ ...hit, cached: true });

  const wheres: string[] = [];
  let dbaUsed = false;
  let fullText: string | null = null;

  if (hasDiscrete) {
    if (fUsdot) wheres.push(`dot_number='${esc(fUsdot)}'`);
    if (fDocket) {
      const slots = ['1', '2', '3'];
      if (fDocketPrefix) {
        wheres.push(`(${slots.map((s) => `(docket${s}prefix='${esc(fDocketPrefix)}' AND docket${s}='${esc(fDocket)}')`).join(' OR ')})`);
      } else {
        wheres.push(`(${slots.map((s) => `docket${s}='${esc(fDocket)}'`).join(' OR ')})`);
      }
    } else if (fDocketPrefix) {
      const slots = ['1', '2', '3'];
      wheres.push(`(${slots.map((s) => `docket${s}prefix='${esc(fDocketPrefix)}'`).join(' OR ')})`);
    }
    if (fPhone) wheres.push(`phone like '%${esc(fPhone)}%'`);
    if (fName) wheres.push(`upper(legal_name) like '%${esc(fName.toUpperCase())}%'`);
    if (fDba) { wheres.push(`upper(dba_name) like '%${esc(fDba.toUpperCase())}%'`); dbaUsed = true; }
    if (fContact) {
      const c = fContact.toUpperCase();
      wheres.push(`(upper(company_officer_1) like '%${esc(c)}%' OR upper(company_officer_2) like '%${esc(c)}%')`);
    }
    if (fCity) wheres.push(`upper(phy_city) like '%${esc(fCity.toUpperCase())}%'`);
    if (fZip) wheres.push(`phy_zip like '%${esc(fZip)}%'`);
  } else if (q) {
    if (qPhone) {
      // Phone numbers are stored as ten raw digits, so this is an equality match.
      wheres.push(`phone='${esc(qPhone)}'`);
    } else if ((/^\d+$/.test(qStripped) || qMcMatch) && qDigits) {
      // Docket numbers can sit in any of the three slots. Phone numbers are
      // stored as ten raw digits, so only match them for phone-shaped input:
      // the old `phone like '%…%'` ran a full scan on every USDOT lookup and
      // was a major contributor to the throttling.
      const conditions = [
        `dot_number='${esc(qDigits)}'`,
        ...['1', '2', '3'].map((slot) => `docket${slot}='${esc(qDigits)}'`),
      ];
      wheres.push(`(${conditions.join(' OR ')})`);
    } else {
      // SoQL full-text search is index-backed (~0.4s). A leading-wildcard LIKE
      // scan over the federated census takes 5s+ and times out, which is what
      // used to push every name search onto the SAFER fallback.
      fullText = q;
    }
  }

  // `state` is the physical U.S. state. Do not map a state code to a
  // nationality here: CA is California, while country=CA is Canada.
  if (country === 'US') {
    wheres.push(`(phy_nationality_indicator='U' OR phy_nationality_indicator IS NULL)`);
  } else if (country === 'CA') {
    wheres.push(`phy_nationality_indicator='C'`);
  } else if (country === 'MX') {
    wheres.push(`phy_nationality_indicator='M'`);
  }
  if (state) {
    wheres.push(`phy_state='${esc(state)}'`);
  }
  // Authority status is a filter of its own: applying a date range must never
  // imply "active only" (that used to silently hide inactive and DOT-only carriers).
  if (status === 'active') {
    wheres.push(`docket1_status_code='A'`);
  } else if (status === 'inactive') {
    wheres.push(`docket1_status_code='I'`);
  } else if (status === 'pending') {
    wheres.push(`(docket1_status_code='P' OR docket2_status_code='P' OR docket3_status_code='P')`);
  } else if (status === 'none') {
    wheres.push(
      `(docket1_status_code IS NULL AND docket2_status_code IS NULL AND docket3_status_code IS NULL)`
    );
  }
  if (hasDates) {
    if (addedFrom) wheres.push(`add_date>='${addedFrom.replace(/-/g, '')}'`);
    if (addedTo) wheres.push(`add_date<='${addedTo.replace(/-/g, '')}'`);
  }

  // BrokerSnapshot-style advanced filters
  if (operation === 'A' || operation === 'B' || operation === 'C') {
    wheres.push(`carrier_operation='${operation}'`);
  }
  if (cargo.length > 0) {
    wheres.push(`(${cargo.map((c) => `${CARGO_MAP[c]} IN ('X','Y')`).join(' OR ')})`);
  }
  if (ratings.length > 0) {
    wheres.push(`safety_rating IN (${ratings.map((r) => `'${r}'`).join(',')})`);
  }
  if (fleetSize.length > 0) {
    wheres.push(`fleetsize IN (${fleetSize.map((f) => `'${f}'`).join(',')})`);
  }
  if (Number.isFinite(powerMin) || Number.isFinite(powerMax)) {
    if (Number.isFinite(powerMin)) wheres.push(`power_units::number >= ${powerMin}`);
    if (Number.isFinite(powerMax)) wheres.push(`power_units::number <= ${powerMax}`);
  }
  if (priorRevoked) wheres.push(`prior_revoke_flag='Y'`);
  if (pendingAuthority) {
    wheres.push(`(docket1_status_code='P' OR docket2_status_code='P' OR docket3_status_code='P')`);
  }
  if (authorityRoles.length > 0) {
    const roleCond = (prefix: string) =>
      `(${['1', '2', '3'].map((s) => `(docket${s}prefix='${prefix}' AND docket${s}_status_code IN ('A','P'))`).join(' OR ')})`;
    const roleExprs = authorityRoles.map(roleCond);
    if (authorityOp === 'and') {
      wheres.push(roleExprs.join(' AND '));
    } else {
      wheres.push(`(${roleExprs.join(' OR ')})`);
    }
  }

  const censusWhere = wheres.join(' AND ');

  // ---- What the local carrier index can answer ------------------------------
  // The index now carries every Advanced-page field (db/carrier-index.sql), so
  // nothing here needs the throttled census any more. This list stays as the
  // single place to record a future gap.
  const indexUnsupported: string[] = [];

  // `dot_number` / `docket_digits` are Postgres integers, so anything larger
  // would be a query error rather than an empty result.
  const asInt4 = (value: string) => {
    const numeric = Number(value);
    return Number.isSafeInteger(numeric) && numeric > 0 && numeric <= 2_147_483_647
      ? numeric
      : undefined;
  };

  // Cargo labels are stored as one bitmask, in CARGO_COLUMNS order.
  const cargoMask = cargo.reduce((mask, label) => {
    const bit = CARGO_BIT.get(CARGO_MAP[label]);
    return bit === undefined ? mask : mask | (1 << bit);
  }, 0);

  const authorityStatus =
    status === 'active' || status === 'inactive' || status === 'pending' || status === 'none'
      ? status
      : undefined;

  const indexFilters: CarrierIndexFilters = {
    q: fullText || undefined,
    name: fName || undefined,
    dba: fDba || undefined,
    usdot: fUsdot ? asInt4(fUsdot) : undefined,
    docket: fDocket ? asInt4(fDocket) : undefined,
    docketPrefix: fDocketPrefix || undefined,
    phone: fPhone || qPhone || undefined,
    city: fCity || undefined,
    state: state || undefined,
    zip: fZip || undefined,
    country: country === 'US' || country === 'CA' || country === 'MX' ? country : undefined,
    status: authorityStatus,
    roles: authorityRoles.length > 0 ? authorityRoles : undefined,
    rolesOp: authorityOp,
    priorRevoked: priorRevoked || undefined,
    operation: operation === 'A' || operation === 'B' || operation === 'C' ? operation : undefined,
    ratings: ratings.length > 0 ? ratings : undefined,
    fleetBuckets: fleetSize.length > 0 ? fleetSize : undefined,
    cargoMask: cargoMask || undefined,
    contact: fContact || undefined,
    // Only a store was selected (dotStatus) with no other filter: list it.
    all:
      dotStatus !== 'active' && !fullText && !qPhone && !hasDiscrete && !state && status === 'all' && !hasDates
        ? true
        : undefined,
    addedFrom: addedFrom || undefined,
    addedTo: addedTo || undefined,
    powerMin: Number.isFinite(powerMin) ? powerMin : undefined,
    powerMax: Number.isFinite(powerMax) ? powerMax : undefined,
  };
  // A plain text search does not count as "filtered": it maps to the index's
  // normal name search and should not grow a notice.
  const indexHasFilters =
    hasDiscrete || !!qPhone || !!state || status !== 'all' || hasDates || dotStatus !== 'active';

  // Filters that depend on the backfilled columns must not be answered from the
  // index until scripts/backfill-carrier-filters.mjs has run: every row is still
  // NULL there, so the query would quietly return nothing.
  const needsFilterColumns = Boolean(
    fZip ||
      fContact ||
      country ||
      operation ||
      cargo.length > 0 ||
      ratings.length > 0 ||
      fleetSize.length > 0 ||
      priorRevoked ||
      authorityRoles.length > 0 ||
      status === 'pending' ||
      status === 'none'
  );
  const filterStatus = needsFilterColumns ? await filterIndexStatus() : null;

  const countFor = async (where: string): Promise<number | null> => {
    const key = fullText ? `count:q:${fullText}` : `count:${where}`;
    const hit = cached(key);
    if (typeof hit === 'number') return hit;
    try {
      const rows = await sodaJson<Row[]>(
        CENSUS,
        {
          $select: 'count(*)',
          ...(fullText ? { $q: fullText } : where ? { $where: where } : {}),
        },
        sodaOpts
      );
      const raw = Array.isArray(rows) && rows[0] ? rows[0].count : undefined;
      const total = raw === undefined ? null : Number(raw) || 0;
      if (total !== null) remember(key, total, COUNT_TTL);
      return total;
    } catch {
      // A missing total must never fail the search itself.
      return null;
    }
  };

  const fetchRows = (where: string) =>
    sodaJson<Row[]>(
      CENSUS,
      {
        $limit: String(limit),
        $offset: String(offset),
        ...(fullText ? { $q: fullText } : where ? { $where: where } : {}),
        ...(hasDates ? { $order: 'add_date DESC' } : {}),
      },
      sodaOpts
    );

  const fetchRowsWithDbaFallback = async (where: string): Promise<Row[]> => {
    try {
      return await fetchRows(where);
    } catch (e) {
      const err = asSodaError(e);
      // Only a 400 can mean "this column does not exist". Retrying on a 429
      // just doubles the throttling that caused it.
      if (err.status === 400 && dbaUsed) {
        console.warn('dba_name column not supported — DBA filter skipped');
        return fetchRows(wheres.filter((w) => !w.includes('dba_name')).join(' AND '));
      }
      throw e;
    }
  };

  const censusPayload = (rows: Row[], count: number | null): Record<string, unknown> => {
    const results = rows.map(mapCarrier);
    // Exact lookups return only equality matches, so the row count is the total
    // and the count(*) request (the most expensive query) can be skipped. When
    // the count alone is throttled we still show the page we do have.
    const total = qIsExact
      ? results.length
      : typeof count === 'number'
        ? count
        : results.length;

    const payload: Record<string, unknown> = {
      results: loggedIn ? results : maskCarriers(results),
      total,
      page,
      limit,
      pages: Math.max(1, Math.ceil(total / limit)),
      cached: false,
      source: 'census',
    };
    // An empty name result falls through to SAFER below; don't pin it so the
    // next search retries the live census.
    if (!(fullText && results.length === 0)) remember(cacheKey, payload);
    return payload;
  };

  /**
   * Explains what an index-backed answer covers. Only shown when filters were
   * applied; a plain name search is the index's normal, complete path.
   */
  const indexNotice = (store: string): string | undefined => {
    if (!indexHasFilters) return undefined;
    const bits = [
      store === 'inactive'
        ? 'Results come from the local index of DOT-inactive carriers.'
        : store === 'active and inactive'
          ? 'Active and DOT-inactive carriers are merged from the local index, so paging across the two stores is approximate.'
          : 'Results come from the local carrier index (DOT-active carriers only).',
    ];
    if ((fName || fDba) && !fullText) bits.push('Name filters use word-prefix matching.');
    if (fContact) bits.push('Contact matches by prefix.');
    if (sodaCooldown(CENSUS)) {
      bits.push('The live FMCSA census is rate-limited right now, so census-only fields may be missing.');
    }
    return bits.join(' ');
  };

  const indexPayload = async (): Promise<SearchOutcome | null> => {
    if (!isCarrierIndexEnabled()) return null;
    // Never answer a census-only filter from a narrower dataset: the result
    // would look like the filter was applied when it was not.
    if (indexUnsupported.length > 0) return null;
    // The backfilled columns are still NULL until the filter backfill runs.
    if (filterStatus && !filterStatus.ready) return null;
    // There is always at least one criterion by now (an empty search is a 400),
    // but stay defensive rather than running a full-table query.
    if (!fullText && !qPhone && !hasDiscrete && !state && status === 'all' && dotStatus === 'active' && !hasDates) {
      return null;
    }
    // The census itself ignores `q` when discrete fields are present; keep that
    // behaviour rather than inventing a new meaning here.
    if (fullText && hasDiscrete) return null;

    const wantsInactive = dotStatus === 'inactive' || dotStatus === 'any';
    if (wantsInactive && !isInactiveIndexEnabled()) {
      return {
        error: {
          message:
            'DOT-inactive carriers are stored in a separate index that is not configured yet, and the live census is rate-limited by DOT. Active-carrier searches keep working.',
          status: 503,
          retryable: false,
          detail: 'CARRIER_INACTIVE_DATABASE_URL is not configured',
        },
      };
    }

    let indexed: CarrierIndexResult | null;
    let store = 'active';

    if (dotStatus === 'inactive') {
      indexed = await searchInactiveCarriers(indexFilters, limit, offset);
      store = 'inactive';
    } else if (dotStatus === 'any') {
      // Two projects cannot be UNIONed, so both are queried and merged here.
      const [activeRows, inactiveRows] = await Promise.all([
        searchCarrierIndexFiltered(indexFilters, limit, offset),
        searchInactiveCarriers(indexFilters, limit, offset),
      ]);
      if (!activeRows && !inactiveRows) return null;
      const merged = new Map<number, IndexedCarrier>();
      for (const row of [...(activeRows?.rows ?? []), ...(inactiveRows?.rows ?? [])]) {
        if (!merged.has(row.dot_number)) merged.set(row.dot_number, row);
      }
      const rows = [...merged.values()]
        .sort((a, b) => a.legal_name.localeCompare(b.legal_name))
        .slice(0, limit);
      indexed = {
        rows,
        total: (activeRows?.total ?? 0) + (inactiveRows?.total ?? 0),
        estimated: true,
      };
      store = 'active and inactive';
    } else {
      indexed = await searchCarrierIndexFiltered(indexFilters, limit, offset);
    }

    // The store itself is unavailable (not configured / cooling down / errored):
    // let the caller try SAFER or the census.
    if (!indexed) return null;

    // A *successful* query that matched nothing is a real answer, not a failure.
    // Only a plain name search (no filters) is left to SAFER, which can search
    // names but cannot honour filters. Treating "0 rows" as "could not answer"
    // is what turned "Last 7 days + state=FL" into a 503.
    if (indexed.rows.length === 0 && fullText && !indexHasFilters) return null;

    const results = indexed.rows.map(mapIndexedCarrier);
    const payload: Record<string, unknown> = {
      results: loggedIn ? results : maskCarriers(results),
      total: indexed.total,
      page,
      limit,
      pages: Math.max(1, Math.ceil(indexed.total / limit)),
      cached: false,
      source: 'index',
      estimated: indexed.estimated,
    };
    const notice = indexNotice(store);
    const notes: string[] = notice ? [notice] : [];
    if (indexed.rows.length === 0) {
      notes.push(
        qPhone
          ? `No carrier in the local index uses phone (${qPhone.slice(0, 3)}) ${qPhone.slice(3, 6)}-${qPhone.slice(6)}.`
          : 'No carrier in the local index matches these filters.'
      );
    }
    if (wantsInactive) {
      const inactive = await inactiveIndexStatus();
      if (!inactive.ready) {
        notes.push(
          `The DOT-inactive store is still being loaded (${indexed.total.toLocaleString()} carriers so far), so this list is partial.`
        );
      }
    }
    if (notes.length > 0) payload.notice = notes.join(' ');
    // A fallback answer is only reused briefly so the census is retried soon.
    remember(cacheKey, payload, FALLBACK_TTL);
    return { payload };
  };
  const runCensus = async (): Promise<SearchOutcome> => {
    const [rows, count] = await Promise.all([
      fetchRowsWithDbaFallback(censusWhere),
      qIsExact ? Promise.resolve(null) : countFor(censusWhere),
    ]);
    if (!Array.isArray(rows)) {
      throw new Error('The FMCSA census feed returned an unexpected response.');
    }
    return { payload: censusPayload(rows, count) };
  };

  /**
   * SAFER keeps the most common searches usable while the census feed is
   * throttled. Advanced filters cannot be honoured there, so only the simple
   * page falls back.
   */
  const saferFallback = async (reason: 'slow' | 'no-match' = 'slow'): Promise<SearchOutcome | null> => {
    const note = (detail: string) =>
      reason === 'no-match'
        ? `No exact census match — ${detail}`
        : `The live census feed is slow right now — ${detail}`;

    if (qIsExact && qDigits) {
      // "MC123" can only be a docket number, but a bare number can be either a
      // USDOT or an MC number, so try USDOT first and docket second.
      const lookups = [await fetchSaferSnapshot(qDigits, qMcMatch ? 'MC_MX' : 'USDOT')];
      if (!qMcMatch && !lookups[0]?.carrier) {
        lookups.push(await fetchSaferSnapshot(qDigits, 'MC_MX'));
      }

      const seen = new Set<string>();
      const carriers: SaferCarrier[] = [];
      for (const lookup of lookups) {
        const carrier = lookup?.carrier;
        if (!carrier || seen.has(carrier.usdot)) continue;
        seen.add(carrier.usdot);
        carriers.push(carrier);
      }

      if (carriers.length > 0) {
        const results = carriers.map((carrier) => ({
          ...carrier,
          partial: true,
        })) as unknown as CarrierRecord[];
        const payload = {
          results: loggedIn ? results : maskCarriers(results),
          total: results.length,
          page: 1,
          limit,
          pages: 1,
          cached: false,
          source: 'safer',
          notice: note('showing basic details from FMCSA SAFER.'),
        };
        // Deliberately not cached: the census recovers eventually, and the next
        // search must be allowed to return full data. SAFER responses are cached
        // inside lib/safer.ts, so a retry is still fast.
        return { payload };
      }
      if (lookups.some((lookup) => lookup?.inactive)) {
        return {
          payload: {
            results: [],
            total: 0,
            page: 1,
            limit,
            pages: 1,
            cached: false,
            source: 'safer',
            notice: `USDOT/MC ${qDigits} is marked INACTIVE in FMCSA SAFER.`,
          },
        };
      }
      // SAFER answered and does not know the number: that is a legitimate "not
      // found", not an outage. Only an unreachable SAFER (null) leaves us
      // without an answer, and then the caller reports the census failure.
      if (lookups.every((lookup) => lookup !== null)) {
        return {
          payload: {
            results: [],
            total: 0,
            page: 1,
            limit,
            pages: 1,
            cached: false,
            source: 'safer',
            notice: note(
              `FMCSA SAFER has no record of ${qMcMatch ? 'MC' : 'USDOT'} ${qDigits} either; it may be newly registered.`
            ),
          },
        };
      }
    }

    if (q && !qIsExact && !qPhone && !hasDiscrete) {
      const found = await searchSaferByName(q, limit);
      if (found && found.results.length === 0) {
        // SAFER searched successfully and found nothing. Report that instead of
        // a 503, which would suggest the query never ran at all.
        return {
          payload: {
            results: [],
            total: 0,
            page: 1,
            limit,
            pages: 1,
            cached: false,
            source: 'safer',
            notice: note(`FMCSA SAFER has no match for "${q}" either.`),
          },
        };
      }
      if (found && found.results.length > 0) {
        const results = found.results.map((carrier) => ({
          ...carrier,
          partial: true,
        })) as unknown as CarrierRecord[];
        const payload = {
          results: loggedIn ? results : maskCarriers(results),
          total: found.total,
          page: 1,
          limit,
          pages: 1,
          cached: false,
          source: 'safer',
          notice: found.relaxed
            ? note(`FMCSA SAFER has no exact match, so these are matches for "${found.relaxed}".`)
            : found.capped
              ? note(`showing the first ${limit} name matches from FMCSA SAFER (basic details).`)
              : note('showing matches from FMCSA SAFER (basic details).'),
        };
        // Not cached either, so the next search retries the live census first.
        return { payload };
      }
    }

    return null;
  };

  /**
   * Exact USDOT / MC lookup answered from the stores: the active project first,
   * then the inactive project, so a carrier the census cannot serve still resolves.
   */
  const indexExactPayload = async (): Promise<SearchOutcome | null> => {
    if (!qIsExact || !qDigits || !isCarrierIndexEnabled()) return null;
    const numeric = Number(qDigits);
    if (!Number.isSafeInteger(numeric)) return null;

    let rows = (await lookupCarrierIndexByNumber(numeric, limit)) ?? [];
    if (rows.length === 0 && isInactiveIndexEnabled()) {
      rows = (await lookupInactiveCarrierByNumber(numeric, limit)) ?? [];
    }
    if (rows.length === 0) return null;

    const results = rows.map(mapIndexedCarrier);
    const payload: Record<string, unknown> = {
      results: loggedIn ? results : maskCarriers(results),
      total: results.length,
      page: 1,
      limit,
      pages: 1,
      cached: false,
      source: 'index',
    };
    remember(cacheKey, payload, FALLBACK_TTL);
    return { payload };
  };

  const indexFallback = async (): Promise<SearchOutcome | null> =>
    (await indexExactPayload()) ?? (await indexPayload());

  /** Labels an answer that had to come from the DB because the census did not. */
  const noteCensusUnavailable = (outcome: SearchOutcome): SearchOutcome => {
    const payload = outcome.payload;
    if (!payload) return outcome;
    const existing = typeof payload.notice === 'string' ? payload.notice : '';
    payload.notice = `${existing ? `${existing} ` : ''}Live FMCSA census unavailable — answered from the local carrier index.`;
    return outcome;
  };

  const run = async (): Promise<SearchOutcome> => {
    try {
      // 1. The live census is the source of truth, so it is tried first. The wait
      //    is capped at CENSUS_GRACE_MS (2.5 s), and the circuit breaker in
      //    lib/soda.ts makes an already-throttled feed fail in milliseconds.
      const census = runCensus();
      const settled = census.then(
        (outcome) => ({ kind: 'ok' as const, outcome }),
        (error: unknown) => ({ kind: 'error' as const, error })
      );

      let timer: ReturnType<typeof setTimeout> | undefined;
      const grace = new Promise<{ kind: 'timeout' }>((resolve) => {
        timer = setTimeout(() => resolve({ kind: 'timeout' }), CENSUS_GRACE_MS);
      });

      let first:
        | { kind: 'ok'; outcome: SearchOutcome }
        | { kind: 'error'; error: unknown }
        | { kind: 'timeout' };
      try {
        first = await Promise.race([settled, grace]);
      } finally {
        if (timer) clearTimeout(timer);
      }

      if (first.kind === 'ok') {
        // An empty full-text answer is still an answer, but the DB copy can hold
        // carriers added since the last census refresh.
        const results = first.outcome.payload?.['results'];
        if (fullText && Array.isArray(results) && results.length === 0) {
          const fromIndex = await indexFallback();
          if (fromIndex) return fromIndex;
          const fromSafer = await saferFallback('no-match');
          if (fromSafer) return fromSafer;
        }
        return first.outcome;
      }

      // 2. Census timed out or failed: answer from the local stores.
      const fromIndex = await indexFallback();
      if (fromIndex) {
        censusAbort.abort();
        console.warn('[api/search] answered from carrier index', {
          reason: first.kind,
          query: fullText ? `$q=${fullText}` : censusWhere,
        });
        return noteCensusUnavailable(fromIndex);
      }

      // 3. The stores have nothing usable: SAFER keeps simple lookups alive.
      const fromSafer = await saferFallback();
      if (fromSafer) {
        censusAbort.abort();
        return fromSafer;
      }

      // 4. Nothing else can answer; surface the census result/error.
      if (first.kind === 'error') throw first.error;
      return await census;
    } catch (e) {
      const err = asSodaError(e);
      console.error('[api/search] census lookup failed', {
        status: err.status,
        retryable: err.retryable,
        requestId: err.requestId,
        query: fullText ? `$q=${fullText}` : censusWhere,
      });
      // The census failed outright: answer from the local stores before giving up.
      const fromIndex = await indexFallback();
      if (fromIndex) return noteCensusUnavailable(fromIndex);
      // SAFER covers simple lookups only; advanced filters cannot be honoured there.
      if (q && !qPhone && !hasDiscrete) {
        const fromSafer = await saferFallback();
        if (fromSafer) return fromSafer;
      }
      // Say what is actually unavailable and for how long, instead of promising
      // a retry "in a few seconds" that the throttled origin cannot honour.
      const censusOnly =
        indexUnsupported.length > 0
          ? ` ${indexUnsupported.join(', ')} can only be searched in the live census.`
          : '';
      const indexNote = isCarrierIndexEnabled()
        ? ' Name, USDOT, state and status searches keep working from the local carrier index.'
        : '';
      const backfillNote =
        filterStatus && !filterStatus.ready
          ? ` The Advanced filter columns are still being loaded${filterStatus.progress ? ` (${filterStatus.progress})` : ''}; they will answer locally once that finishes.`
          : '';
      const cooldown = sodaCooldown(CENSUS);
      return {
        error: {
          message: err.retryable
            ? `The FMCSA census feed is rate-limited by DOT right now.${censusOnly}${indexNote}${backfillNote}`
            : 'DOT search failed.',
          status: err.retryable ? 503 : 502,
          retryable: err.retryable,
          retryAfter: cooldown?.secondsLeft ?? 60,
          detail:
            indexUnsupported.length > 0
              ? `FMCSA census feed rate-limited; ${indexUnsupported.join(', ')} unavailable`
              : 'FMCSA census feed rate-limited',
        },
      };
    }
  };

  // Coalesce identical concurrent searches so a double-click (or two users
  // searching the same number) only hits the throttled feed once.
  let pending = inflight.get(cacheKey);
  if (!pending) {
    pending = run().finally(() => inflight.delete(cacheKey));
    inflight.set(cacheKey, pending);
  }
  const outcome = await pending;

  if (outcome.payload) return NextResponse.json(outcome.payload);

  const failure = outcome.error ?? { message: 'DOT search failed.', status: 502, retryable: false };
  const response = NextResponse.json(
    {
      error: failure.message,
      retryable: failure.retryable,
      detail: failure.detail ?? 'FMCSA census feed unavailable',
    },
    { status: failure.status }
  );
  if (failure.retryable) response.headers.set('Retry-After', String(failure.retryAfter ?? 60));
  return response;
}