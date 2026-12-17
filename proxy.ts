import { auth } from '@/lib/auth/server';

export default auth.middleware({
  // Redirects unauthenticated users to sign-in page
  loginUrl: '/auth/sign-in',
});

export const config = {
  // /admin is redirected to sign-in at the edge; the page then re-checks the
  // ADMIN_EMAILS allowlist server-side (and 404s everyone else).
  matcher: ['/account/:path*', '/admin/:path*'],
};