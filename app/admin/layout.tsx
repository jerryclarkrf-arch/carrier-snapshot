import type { Metadata } from 'next';
import Link from 'next/link';
import { BrandLockup } from '@/components/Plate';
import { signOut } from '@/app/auth/sign-out/actions';
import { getAdminUser } from '@/lib/admin/auth';

export const metadata: Metadata = {
  title: 'Admin',
  robots: { index: false, follow: false },
};

export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  const admin = await getAdminUser();

  return (
    <div className="min-h-screen bg-paper font-sans text-ink antialiased">
      <header className="border-b-2 border-ink bg-paper">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 sm:px-6">
          <BrandLockup />
          <span className="border border-ink/30 bg-ink px-2 py-1 font-mono text-[10px] uppercase tracking-[0.16em] text-paper">
            Admin console
          </span>
          <div className="ml-auto flex items-center gap-3">
            <Link
              href="/"
              className="font-mono text-[10px] uppercase tracking-[0.12em] text-steel hover:text-ink"
            >
              ← Public site
            </Link>
            {admin && (
              <span className="hidden font-mono text-[10px] uppercase tracking-[0.12em] text-steel sm:inline">
                {admin.email}
              </span>
            )}
            <form action={signOut}>
              <button type="submit" className="font-mono text-[10px] uppercase tracking-[0.12em] text-steel hover:text-ink">
                Sign out
              </button>
            </form>
          </div>
        </div>
        <div className="road-rule" aria-hidden="true" />
      </header>
      {children}
    </div>
  );
}
