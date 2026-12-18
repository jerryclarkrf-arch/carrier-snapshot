# Product analytics (PostHog Cloud, free tier)

The app reports to **PostHog Cloud** — the free tier includes **1M events/month,
5,000 session recordings, feature flags and 1-year data retention**, with no
credit card and no overage charges (collection pauses at the limit).

Vercel Web Analytics stays enabled as well (50k events/month, 1-month window);
PostHog is what gives the longer history, funnels and session replay.

## Setup

1. Create a project at <https://us.posthog.com> (or `eu.posthog.com`).
2. Project settings → **Project API key** — copy the `phc_…` value.
3. Set the environment variable and redeploy (it is inlined at build time):

```dotenv
NEXT_PUBLIC_POSTHOG_KEY=phc_xxxxxxxxxxxxxxxx
# optional, defaults to the US host
NEXT_PUBLIC_POSTHOG_HOST=https://us.i.posthog.com
```

Until the key exists `components/PostHogAnalytics.tsx` renders nothing and
`lib/analytics.ts` no-ops, so the app behaves exactly as before. The
`/admin` → Analytics card shows **posthog connected** / **awaiting key**.

## What is captured

| Event | When | Properties |
|---|---|---|
| `$pageview` | every route change | current URL |
| `$pageleave` | leaving a page | — |
| `carrier_search` | one per search | `surface` (`quick`/`advanced`), `source` (`census`/`index`/`safer`), `results` bucket (`0`, `1`, `2-10`, `11-50`, `50+`), `query_kind` (`dot`/`mc`/`phone`/`name`), `filter_groups` count |
| `$identify` | signed-in session | user id, email, name |

**Deliberately not captured:** the search text itself (it can be a phone number
or a person's name), and anything from `/admin`, `/auth` or `/account` — those
routes are excluded from pageviews, and session recording is stopped while they
are open (`posthog.stopSessionRecording()`).

`autocapture` is off: the search screens render carrier records and we only want
the deliberate events above. Session recordings mask all inputs
(`session_recording: { maskAllInputs: true }`).

## Privacy notes

- PostHog uses first-party cookies/localStorage for persistence, so a short
  cookie/privacy note on the public site is appropriate. If you would rather
  avoid cookies entirely, set `persistence: 'memory'` in
  `components/PostHogAnalytics.tsx` (sessions will be shorter but no cookie is
  written), or switch to Umami/self-hosted, which need no consent banner.
- `/admin` lists every user's email. It is excluded from capture and recording;
  keep that list in `EXCLUDED` if you add more internal routes.

## Verifying

- `/admin` → Analytics card → **posthog connected**.
- PostHog → **Activity → Live events** while you run a search; the
  `carrier_search` event should appear with `surface`, `source` and `results`.
- PostHog → **Session replay** should show recordings for public pages only.

## Retention and limits

| Limit | Free tier |
|---|---|
| Events | 1,000,000 / month (analytics) |
| Session recordings | 5,000 / month |
| Data retention | 1 year (2 years after adding a card) |
| Projects | 1 |
