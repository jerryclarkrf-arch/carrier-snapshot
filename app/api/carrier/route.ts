import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@/lib/auth/server';
import { sodaJson } from '@/lib/soda';
import { fetchSaferSnapshot } from '@/lib/safer';
import { hasCargo, lookupCarrierIndexByNumber, type IndexedCarrier } from '@/lib/carrier-index';
import { censusResource } from '@/lib/dot-api';

export const dynamic = 'force-dynamic';
export const maxDuration = 20;

const CENSUS = censusResource();
const TTL = 60 * 60 * 1000;
const MAX_CACHE = 500;
const cache = new Map<string, { ts: number; data: unknown }>();

const SELECT = [
  'dot_number',
  'legal_name',
  'dba_name',
  'company_officer_1',
  'classdef',
  'email_address',
  'phy_street',
  'phy_city',
  'phy_state',
  'phy_zip',
  'carrier_mailing_street',
  'carrier_mailing_city',
  'carrier_mailing_state',
  'carrier_mailing_zip',
  'crgo_genfreight',
  'crgo_freshprod',
  'crgo_meat',
  'crgo_coldfood',
  'hm_ind',
  'docket1prefix',
  'docket2prefix',
  'docket3prefix',
  'docket1_status_code',
  'status_code',
  'add_date',
  'mcsipdate',
].join(',');

const STATUS: Record<string, string> = { A: 'Active', I: 'Inactive', P: 'Pending' };
const ENTITY_TYPE: Record<string, string> = { MC: 'Motor Carrier', MX: 'Broker', FF: 'Freight Forwarder' };
const ENTITY_ORDER = ['Motor Carrier', 'Broker', 'Freight Forwarder'];

type Row = Record<string, unknown>;
const str = (row: Row, key: string) => {
  const value = row[key];
  return value === undefined || value === null ? null : String(value);
};
const flag = (value: unknown) => value === 'Y' || value === 'X';
const statusLabel = (code: string | null) =>
  code ? STATUS[code.toUpperCase()] || code : 'Unknown';
const fmtDate = (value: string | null) => {
  if (!value) return null;
  const digits = value.slice(0, 10).replace(/-/g, '');
  return digits.length === 8
    ? `${digits.slice(4, 6)}/${digits.slice(6, 8)}/${digits.slice(0, 4)}`
    : value;
};
const entityTypesOf = (row: Row) => {
  const found = [str(row, 'docket1prefix'), str(row, 'docket2prefix'), str(row, 'docket3prefix')]
    .map((prefix) => ENTITY_TYPE[(prefix || '').toUpperCase()])
    .filter((type): type is string => Boolean(type));
  return ENTITY_ORDER.filter((type) => found.includes(type));
};

export async function GET(req: NextRequest) {
  const dot = (new URL(req.url).searchParams.get('dot') || '').replace(/\D/g, '');
  if (!dot) return NextResponse.json({ error: 'dot param required' }, { status: 400 });

  const { data: session } = await auth.getSession();
  const loggedIn = Boolean(session?.user);

  const mask = (details: Record<string, unknown>) => {
    if (loggedIn) return details;
    return {
      ...details,
      email: details.email ? 'xxx@xxx.xxx' : details.email,
      companyOfficer: details.companyOfficer ? 'XXXXX' : details.companyOfficer,
    };
  };

  // The cache is shared by signed-in and signed-out visitors, so it holds the
  // unmasked record and each response is masked for the current visitor.
  const hit = cache.get(dot);
  if (hit && Date.now() - hit.ts < TTL) {
    const cached = hit.data as { details: Record<string, unknown>; source: string };
    return NextResponse.json({
      details: mask(cached.details),
      source: cached.source,
      cached: true,
    });
  }

  // The census is a federated dataset that DOT throttles for hours, SAFER has no
  // email, and the index has no owner/addresses/cargo. Neither fallback is
  // complete on its own, so the index row is fetched once and merged in.
  const indexedRow = async (): Promise<IndexedCarrier | null> => {
    const numeric = Number(dot);
    if (!Number.isSafeInteger(numeric)) return null;
    // The index also matches docket digits, so prefer the exact USDOT row.
    const rows = await lookupCarrierIndexByNumber(numeric, 5);
    return rows?.find((row) => row.dot_number === numeric) ?? rows?.[0] ?? null;
  };

  // Run both in parallel: when the census is cooling down it fails in
  // milliseconds, and the index must not add its latency to SAFER's.
  const [indexed, censusRows] = await Promise.all([
    indexedRow(),
    sodaJson<Row[]>(
      CENSUS,
      { $limit: '1', $select: SELECT, $where: `dot_number='${dot}'` },
      { attempts: 1, timeoutMs: 4000 }
    ).catch((error: unknown) => {
      console.warn('[api/carrier] census failed', {
        dot,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }),
  ]);

  const row = Array.isArray(censusRows) ? censusRows[0] : undefined;
  if (row) {
    const details = {
      email: str(row, 'email_address') || indexed?.email || null,
      companyOfficer: str(row, 'company_officer_1'),
      authType: str(row, 'classdef'),
      mcs150: fmtDate(str(row, 'mcsipdate')),
      addDate: fmtDate(str(row, 'add_date')),
      dotStatus: statusLabel(str(row, 'status_code')),
      authStatus: statusLabel(str(row, 'docket1_status_code')),
      entityTypes: entityTypesOf(row),
      entityType: entityTypesOf(row)[0] || null,
      phy: {
        street: str(row, 'phy_street') || undefined,
        city: str(row, 'phy_city') || undefined,
        state: str(row, 'phy_state') || undefined,
        zip: str(row, 'phy_zip') || undefined,
      },
      mail: {
        street: str(row, 'carrier_mailing_street') || undefined,
        city: str(row, 'carrier_mailing_city') || undefined,
        state: str(row, 'carrier_mailing_state') || undefined,
        zip: str(row, 'carrier_mailing_zip') || undefined,
      },
      cargo: {
        'General Freight': flag(row.crgo_genfreight),
        'Fresh Produce': flag(row.crgo_freshprod),
        Meat: flag(row.crgo_meat),
        Refrigerated: flag(row.crgo_coldfood),
        Hazmat: flag(row.hm_ind),
      },
    };
    const source = 'census';
    if (cache.size >= MAX_CACHE) {
      const oldest = cache.keys().next().value;
      if (oldest) cache.delete(oldest);
    }
    cache.set(dot, { ts: Date.now(), data: { details, source } });
    return NextResponse.json({ details: mask(details), source });
  }

  const safer = await fetchSaferSnapshot(dot);
  const carrier = safer?.carrier ?? null;

  if (carrier || indexed) {
    const indexedEntity = indexed?.docket_prefix
      ? ENTITY_TYPE[indexed.docket_prefix.toUpperCase()] ?? null
      : null;
    const entityTypes =
      carrier && carrier.entityTypes.length > 0
        ? carrier.entityTypes
        : indexedEntity
          ? [indexedEntity]
          : [];
    const details = {
      email: carrier?.email || indexed?.email || null,
      // SAFER does not publish the company officer, so the index supplies it.
      companyOfficer: carrier?.companyOfficer ?? indexed?.company_officer_1 ?? null,
      authType: carrier?.authType ?? null,
      mcs150: indexed?.mcs150_date ? fmtDate(indexed.mcs150_date) : carrier?.mcs150 ?? null,
      addDate: indexed?.add_date ? fmtDate(indexed.add_date) : carrier?.addDate ?? null,
      dotStatus: indexed?.status_code
        ? statusLabel(indexed.status_code)
        : carrier?.dotStatus ?? 'Unknown',
      authStatus: indexed?.docket_status
        ? statusLabel(indexed.docket_status)
        : carrier?.authStatus ?? 'Unknown',
      entityTypes,
      entityType: entityTypes[0] ?? null,
      phy: {
        street: carrier?.phy.street,
        city: carrier?.phy.city || indexed?.city || undefined,
        state: carrier?.phy.state || indexed?.state || undefined,
        zip: carrier?.phy.zip,
      },
      mail: carrier?.mail ?? {},
      // Prefer the census cargo bits carried on the index row; SAFER has none.
      cargo: carrier?.cargo ?? {
        'General Freight': hasCargo(indexed?.cargo_flags, 'crgo_genfreight'),
        'Fresh Produce': hasCargo(indexed?.cargo_flags, 'crgo_produce'),
        Meat: hasCargo(indexed?.cargo_flags, 'crgo_meat'),
        Refrigerated: hasCargo(indexed?.cargo_flags, 'crgo_coldfood'),
        Hazmat: hasCargo(indexed?.cargo_flags, 'hm_ind'),
      },
    };
    const source = carrier ? 'safer' : 'index';
    // An index-only card is a stop-gap: do not pin it for an hour after SAFER
    // (and the census) recover.
    if (carrier) cache.set(dot, { ts: Date.now(), data: { details, source } });
    return NextResponse.json({ details: mask(details), source });
  }

  return NextResponse.json({ error: 'Carrier details unavailable.' }, { status: 404 });
}
