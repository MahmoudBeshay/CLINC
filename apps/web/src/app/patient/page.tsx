'use client';

import { useI18n } from '@/lib/language-provider';

export default function PatientPortalPage() {
  const { t } = useI18n();
  return (
    <main style={{ minHeight: '100vh', padding: 24 }}>
      <h1>
        {t('appTitle')} — {t('patientPortal')}
      </h1>
      <p>Phase 1: OTP login, booking, history, results, chat.</p>
    </main>
  );
}
