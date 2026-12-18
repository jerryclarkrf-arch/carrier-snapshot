import { notFound } from 'next/navigation';
import { auth } from '@/lib/auth/server';

export interface AdminUser {
  id: string;
  email: string;
  name: string | null;
}

/**
 * Comma-separated allowlist from ADMIN_EMAILS. Deliberately fail-closed: with the
 * variable unset nobody is an admin, so a missing env var can never expose the
 * console.
 */
export function adminEmails(): string[] {
  return (process.env.ADMIN_EMAILS || '')
    .split(',')
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
}

/** The signed-in user, but only when their email is on the allowlist. */
export async function getAdminUser(): Promise<AdminUser | null> {
  const allow = adminEmails();
  if (allow.length === 0) return null;

  const { data: session } = await auth.getSession();
  const user = session?.user;
  if (!user?.email) return null;
  if (!allow.includes(user.email.toLowerCase())) return null;

  return { id: user.id, email: user.email.toLowerCase(), name: user.name ?? null };
}

/**
 * Page guard: anyone who is not an allowlisted admin gets a 404, so the route's
 * existence is not disclosed to ordinary signed-in users.
 */
export async function requireAdminPage(): Promise<AdminUser> {
  const admin = await getAdminUser();
  if (!admin) notFound();
  return admin;
}
