/**
 * Product analytics helper (PostHog Cloud).
 *
 * `capture()` is a no-op until NEXT_PUBLIC_POSTHOG_KEY is configured, so call
 * sites never need a guard. Never send query text: a search can be a phone
 * number or a person's name.
 */
import posthog from 'posthog-js';

const KEY = process.env.NEXT_PUBLIC_POSTHOG_KEY;

export function capture(event: string, properties: Record<string, unknown> = {}): void {
  if (!KEY) return;
  try {
    posthog.capture(event, properties);
  } catch {
    // Analytics must never break a search.
  }
}

/** Coarse result buckets keep events non-identifying. */
export function resultBucket(total: number | null | undefined): string {
  if (!total || total <= 0) return '0';
  if (total === 1) return '1';
  if (total <= 10) return '2-10';
  if (total <= 50) return '11-50';
  return '50+';
}

/** What kind of query was typed, without capturing the query itself. */
export function queryKind(raw: string): string {
  const value = raw.trim();
  if (!value) return 'empty';
  if (/^(mc|ff|mx)\s*-?\s*\d+$/i.test(value.replace(/\s+/g, ''))) return 'mc';
  if (/^[\d\s()+.-]+$/.test(value)) {
    const digits = value.replace(/\D/g, '');
    if (digits.length >= 10) return 'phone';
    if (digits.length > 0) return 'dot';
  }
  return 'name';
}
