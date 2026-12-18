'use client';

import { useEffect, useRef } from 'react';
import { usePathname } from 'next/navigation';
import posthog from 'posthog-js';
import { authClient } from '@/lib/auth/client';

const KEY = process.env.NEXT_PUBLIC_POSTHOG_KEY;
const HOST = process.env.NEXT_PUBLIC_POSTHOG_HOST || 'https://us.i.posthog.com';

/**
 * Never captured and never recorded: the admin console lists every user's email,
 * and the auth/account screens carry credentials.
 */
const EXCLUDED = ['/admin', '/auth', '/account'];

const isExcluded = (path: string) =>
  EXCLUDED.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));

/**
 * PostHog Cloud (free: 1M events/month, 1-year retention).
 *
 * Renders nothing and does nothing until NEXT_PUBLIC_POSTHOG_KEY is set, so the
 * app works unchanged before the project exists. Autocapture is off — the search
 * screens render carrier records, and we only want deliberate, non-PII events.
 */
export default function PostHogAnalytics() {
  const pathname = usePathname();
  const { data: session } = authClient.useSession();
  const ready = useRef(false);

  useEffect(() => {
    if (!KEY || ready.current) return;
    posthog.init(KEY, {
      api_host: HOST,
      capture_pageview: false,
      capture_pageleave: true,
      autocapture: false,
      person_profiles: 'identified_only',
      session_recording: { maskAllInputs: true },
    });
    ready.current = true;
  }, []);

  useEffect(() => {
    if (!KEY || !ready.current) return;
    if (isExcluded(pathname)) {
      posthog.stopSessionRecording();
      return;
    }
    posthog.startSessionRecording();
    posthog.capture('$pageview', { $current_url: window.location.href });
  }, [pathname]);

  useEffect(() => {
    if (!KEY || !ready.current) return;
    const user = session?.user;
    if (user) {
      posthog.identify(user.id, { email: user.email, name: user.name });
    } else if (session === null) {
      posthog.reset();
    }
  }, [session]);

  return null;
}
