'use client';

import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useI18n } from '@/lib/language-provider';
import {
  apiFetch,
  ApiError,
  clearAccessToken,
  getAccessToken,
  StaffMe,
} from '@/lib/api';
import {
  AppointmentStatus,
  setAppointmentStatus,
  TodayAppointment,
  todayList,
} from '@/lib/staff-api';
import type { MessageKey } from '@/lib/i18n';

/** Task-11 badge vocabulary: ok = active, warn = waiting, bad = closed. */
const badgeClass: Record<AppointmentStatus, string> = {
  SCHEDULED: 'badge-warn',
  CHECKED_IN: 'badge-ok',
  COMPLETED: 'badge-ok',
  CANCELLED: 'badge-bad',
  NO_SHOW: 'badge-bad',
};

const badgeKey: Record<AppointmentStatus, MessageKey> = {
  SCHEDULED: 'statusScheduled',
  CHECKED_IN: 'statusCheckedIn',
  COMPLETED: 'completed',
  CANCELLED: 'statusCancelled',
  NO_SHOW: 'noShow',
};

/**
 * Staff appointments dashboard (Phase 2, Task 12): today's appointments
 * (branch-scoped server-side by the API) + check-in / no-show actions +
 * walk-in entry. After check-in the row links to /staff/visits/{visitId}.
 * Doctors see only their own appointments (client-side filter on the
 * included doctor userId; the endpoint has no ?doctorId param).
 */
export default function StaffDashboardPage() {
  const { t, locale } = useI18n();
  const router = useRouter();
  const [me, setMe] = useState<StaffMe | null>(null);
  const [rows, setRows] = useState<TodayAppointment[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!getAccessToken()) {
      router.replace('/staff/login');
      return;
    }
    (async () => {
      try {
        const [meRes, today] = await Promise.all([apiFetch<StaffMe>('/auth/staff/me'), todayList()]);
        setMe(meRes);
        setRows(today);
      } catch {
        // Access token expired (15 min) or invalid: drop the session.
        clearAccessToken();
        router.replace('/staff/login');
      }
    })();
  }, [router]);

  const visible = useMemo(() => {
    if (!rows) return [];
    if (me?.role === 'DOCTOR') return rows.filter((r) => r.doctor.userId === me.id);
    return rows;
  }, [rows, me]);

  const fmtTime = (iso: string) =>
    new Intl.DateTimeFormat(locale === 'ar' ? 'ar-EG' : 'en-GB', {
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(iso));

  const act = async (id: string, status: AppointmentStatus) => {
    setBusy(true);
    setError(null);
    try {
      const updated = await setAppointmentStatus(id, status);
      setRows((prev) =>
        prev
          ? prev.map((r) =>
              r.id === id
                ? {
                    ...r,
                    status: updated.status,
                    visit: status === 'CHECKED_IN' && updated.visitId ? { id: updated.visitId } : r.visit,
                  }
                : r
            )
          : prev
      );
    } catch (err) {
      setError(err instanceof ApiError ? `${err.code ?? err.status}` : 'error');
    } finally {
      setBusy(false);
    }
  };

  if (!me) return <p className="muted">{t('loading')}</p>;

  const canAct = me.role !== 'DOCTOR'; // check-in/no-show are REC/BA/SA (API-enforced)

  return (
    <main className="page page-wide">
      <section className="card">
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 'var(--space-3)',
            marginBottom: 'var(--space-4)',
          }}
        >
          <h2 className="card-title" style={{ margin: 0 }}>
            {t('today')} — {t('appointments')}
          </h2>
          <Link className="btn btn-primary" href="/staff/visits/new">
            {t('walkIn')}
          </Link>
        </div>

        {error && (
          <p className="text-danger small" role="alert" style={{ marginBottom: 'var(--space-3)' }}>
            {t('errorOccurred')} ({error})
          </p>
        )}

        {!rows ? (
          <p className="muted">{t('loading')}</p>
        ) : visible.length === 0 ? (
          <p className="muted">{t('noAppointmentsToday')}</p>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table className="table">
              <thead>
                <tr>
                  <th>{t('time')}</th>
                  <th>{t('patient')}</th>
                  <th>{t('doctor')}</th>
                  <th>{t('status')}</th>
                  <th>{t('actions')}</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((r) => (
                  <tr key={r.id}>
                    <td style={{ whiteSpace: 'nowrap' }}>{fmtTime(r.slotStart)}</td>
                    <td>
                      {r.patient.fullNameAr}
                      <span className="muted small"> · {r.patient.mobile}</span>
                    </td>
                    <td>{r.doctor.user.fullName}</td>
                    <td>
                      <span className={`badge ${badgeClass[r.status]}`}>{t(badgeKey[r.status])}</span>
                    </td>
                    <td>
                      <div style={{ display: 'flex', gap: 'var(--space-2)', flexWrap: 'wrap' }}>
                        {r.status === 'SCHEDULED' && canAct && (
                          <button
                            className="btn"
                            style={{ padding: '2px 8px', fontSize: 13 }}
                            disabled={busy}
                            onClick={() => act(r.id, 'CHECKED_IN')}
                          >
                            {t('checkIn')}
                          </button>
                        )}
                        {(r.status === 'SCHEDULED' || r.status === 'CHECKED_IN') && canAct && (
                          <button
                            className="btn"
                            style={{ padding: '2px 8px', fontSize: 13, color: 'var(--color-danger)' }}
                            disabled={busy}
                            onClick={() => act(r.id, 'NO_SHOW')}
                          >
                            {t('noShow')}
                          </button>
                        )}
                        {r.status === 'CHECKED_IN' && r.visit && (
                          <Link
                            className="btn btn-primary"
                            style={{ padding: '2px 8px', fontSize: 13 }}
                            href={`/staff/visits/${r.visit.id}`}
                          >
                            {t('openVisit')}
                          </Link>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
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
