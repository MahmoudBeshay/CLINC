'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useI18n } from '@/lib/language-provider';
import { apiFetch, clearAccessToken, getAccessToken, StaffMe, ApiError } from '@/lib/api';

interface Branch {
  id: string;
  name: string;
  address?: string | null;
  phone?: string | null;
}

/**
 * Staff dashboard (Phase 0 gate view): proves the session and branch isolation —
 * a branch admin sees only their own branch here, exactly as the API scopes it.
 */
export default function StaffDashboardPage() {
  const { t } = useI18n();
  const router = useRouter();
  const [me, setMe] = useState<StaffMe | null>(null);
  const [branches, setBranches] = useState<Branch[]>([]);
  const [error] = useState<string | null>(null);

  useEffect(() => {
    if (!getAccessToken()) {
      router.replace('/staff/login');
      return;
    }
    (async () => {
      try {
        const meRes = await apiFetch<StaffMe>('/auth/staff/me');
        setMe(meRes);
        // Branch view is admin-only; other staff roles get an empty list, not a logout.
        try {
          const branchesRes = await apiFetch<{ data: Branch[] }>('/admin/branches');
          setBranches(branchesRes.data);
        } catch (err) {
          if (!(err instanceof ApiError && err.status === 403)) throw err;
        }
      } catch {
        // Access token expired (15 min) or invalid: drop the session.
        clearAccessToken();
        router.replace('/staff/login');
      }
    })();
  }, [router]);

  if (error) return <p style={{ color: 'crimson' }}>{error}</p>;
  if (!me) return <p>Loading…</p>;

  return (
    <main className="page">
      <div className="card">
        <h2 className="card-title">{t('staffPortal')}</h2>
        <p>
          {me.id} · role: <strong>{me.role}</strong>
        </p>
      </div>
      <section className="card">
        <h3 className="card-title">{t('actions')}</h3>
        <div style={{ display: 'grid', gap: 'var(--space-2)' }}>
          <Link className="btn" href="/staff/dashboard">
            {t('dashboard')}
          </Link>
          <Link className="btn" href="/staff/labs">
            {t('labs')}
          </Link>
          <Link className="btn" href="/staff/catalog">
            {t('catalog')}
          </Link>
        </div>
      </section>
      <section className="card">
        <h3 className="card-title">Branches</h3>
        {branches.length === 0 ? (
          <p className="muted">—</p>
        ) : (
          <ul style={{ display: 'grid', gap: 'var(--space-1)' }}>
            {branches.map((b) => (
              <li key={b.id}>
                {b.name}
                {b.address ? ` — ${b.address}` : ''}
              </li>
            ))}
          </ul>
        )}
      </section>
      <button
        className="btn"
        onClick={() => {
          clearAccessToken();
          router.replace('/staff/login');
        }}
      >
        {t('signOut')}
      </button>
    </main>
  );
}
