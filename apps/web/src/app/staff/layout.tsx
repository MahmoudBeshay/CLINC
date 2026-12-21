'use client';

import Link from 'next/link';
import { useI18n } from '@/lib/language-provider';

export default function StaffLayout({ children }: { children: React.ReactNode }) {
  const { t, locale, setLocale } = useI18n();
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
      {children}
    </div>
  );
}
