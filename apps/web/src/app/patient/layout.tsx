'use client';

import Link from 'next/link';
import { useI18n } from '@/lib/language-provider';

export default function PatientLayout({ children }: { children: React.ReactNode }) {
  const { t, locale, setLocale } = useI18n();
  return (
    <div style={{ minHeight: '100vh', padding: 24 }}>
      <header style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 24 }}>
        <h1 style={{ fontSize: 18, margin: 0 }}>
          {t('appTitle')} — {t('patientPortal')}
        </h1>
        <nav style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
          <Link href="/staff" style={{ color: 'inherit' }}>
            {t('staffPortal')}
          </Link>
          <button onClick={() => setLocale(locale === 'ar' ? 'en' : 'ar')}>{t('language')}</button>
        </nav>
      </header>
      <nav style={{ display: 'flex', gap: 12, marginBottom: 24, alignItems: 'center' }}>
        <Link href="/patient/chat">{t('chat')}</Link>
      </nav>
      {children}
    </div>
  );
}
