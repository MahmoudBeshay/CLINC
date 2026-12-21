'use client';

import { useI18n } from '@/lib/language-provider';

export default function StaffDashboardPage() {
  const { t } = useI18n();
  return (
    <main>
      <h2>{t('staffPortal')}</h2>
      <p>
        Phase 0 gate view: branches, staff, doctors, schedules (admin CRUD lands with the admin
        increment).
      </p>
    </main>
  );
}
