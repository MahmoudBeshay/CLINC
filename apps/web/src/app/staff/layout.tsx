'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useI18n } from '@/lib/language-provider';
import { apiFetch, getAccessToken, StaffMe } from '@/lib/api';

export default function StaffLayout({ children }: { children: React.ReactNode }) {
  const { t, locale, setLocale } = useI18n();
  // Role for nav gating (client-side UX only — the API RBAC is the real
  // boundary, same pattern as the staff pages gating on me.role).
  const [role, setRole] = useState<string | null>(null);

  useEffect(() => {
    if (!getAccessToken()) return;
    apiFetch<StaffMe>('/auth/staff/me')
      .then((me) => setRole(me.role))
      .catch(() => setRole(null));
  }, []);

  const showCatalog = role === 'SUPER_ADMIN' || role === 'BRANCH_ADMIN';
  // Billing is visible to REC/BA/SA (DOC can read own-visit invoices via the
  // API but has no billing nav entry — same UX-only gating as above).
  const showBilling = role === 'RECEPTIONIST' || role === 'BRANCH_ADMIN' || role === 'SUPER_ADMIN';
  // Reports are SA/BA only (R10; the API RBAC guard is the real boundary).
  const showReports = role === 'SUPER_ADMIN' || role === 'BRANCH_ADMIN';
  // Chat inbox is SA/BA/REC — doctors have no chat access (the API 403s).
  const showChat = role === 'RECEPTIONIST' || role === 'BRANCH_ADMIN' || role === 'SUPER_ADMIN';

  return (
    <div style={{ minHeight: '100vh', padding: 24 }}>
      <header style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 24 }}>
        <h1 style={{ fontSize: 18, margin: 0 }}>
          {t('appTitle')} — {t('staffPortal')}
        </h1>
        <nav style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
          <Link href="/patient" style={{ color: 'inherit' }}>
            {t('patientPortal')}
          </Link>
          <button onClick={() => setLocale(locale === 'ar' ? 'en' : 'ar')}>{t('language')}</button>
        </nav>
      </header>
      <nav style={{ display: 'flex', gap: 12, marginBottom: 24, alignItems: 'center' }}>
        <Link href="/staff">{t('dashboard')}</Link>
        {showBilling && <Link href="/staff/billing">{t('billing')}</Link>}
        {showReports && <Link href="/staff/reports">{t('reports')}</Link>}
        {showChat && <Link href="/staff/chat">{t('chat')}</Link>}
        <Link href="/staff/labs">{t('labQueue')}</Link>
        {showCatalog && <Link href="/staff/labs/catalog">{t('catalog')}</Link>}
      </nav>
      {children}
    </div>
  );
}
