'use client';

import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useI18n } from '@/lib/language-provider';
import { MessageKey } from '@/lib/i18n';
import {
  ApiError,
  clearPatientToken,
  getPatientToken,
  markNotificationRead,
  patientApiFetch,
  patientInvoices,
  patientNotifications,
  patientTimeline,
  PatientInvoiceListItem,
  PatientPortalTimeline,
  PatientProfile,
  PortalNotification,
} from '@/lib/patient-api';

interface Branch {
  id: string;
  name: string;
}
interface Doctor {
  id: string;
  fullName: string;
  specialty: string | null;
  branches: { branchId: string; consultationFee: string }[];
}
interface Slot {
  start: string;
  available: boolean;
  slotMinutes: number;
}
interface Appointment {
  id: string;
  slotStart: string;
  status: string;
  branch?: { name: string };
  doctor?: { user?: { fullName: string } };
}

const ARABIC_DAYS = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];

/** Notification row label per API type (unknown types -> generic label). */
const NOTIF_LABELS: Record<string, MessageKey> = {
  booking_confirm: 'notifBookingConfirm',
  appointment_reminder: 'notifAppointmentReminder',
  appointment_cancelled: 'notifAppointmentCancelled',
  checked_in: 'notifCheckedIn',
  chat_message: 'notifChatMessage',
  lab_result: 'notifLabResult',
};

/** Invoice status -> localized label + badge class (same mapping as staff billing). */
const INVOICE_STATUS_KEY: Record<string, MessageKey> = {
  OPEN: 'open',
  PARTIALLY_PAID: 'partiallyPaid',
  PAID: 'paid',
  VOID: 'voided',
};
const INVOICE_BADGE: Record<string, string> = {
  OPEN: 'badge-warn',
  PARTIALLY_PAID: 'badge-warn',
  PAID: 'badge-ok',
  VOID: 'badge-bad',
};

/**
 * Patient portal home (F3/W3): profile, book branch->doctor->date->slot,
 * my appointments with self-cancel (24h rule enforced server-side).
 */
export default function PatientPortalPage() {
  const { t } = useI18n();
  const router = useRouter();
  const [me, setMe] = useState<PatientProfile | null>(null);
  const [branches, setBranches] = useState<Branch[]>([]);
  const [doctors, setDoctors] = useState<Doctor[]>([]);
  const [branchId, setBranchId] = useState('');
  const [doctorId, setDoctorId] = useState('');
  const [date, setDate] = useState('');
  const [slots, setSlots] = useState<Slot[]>([]);
  const [appointments, setAppointments] = useState<Appointment[]>([]);
  const [timeline, setTimeline] = useState<PatientPortalTimeline | 'error' | null>(null);
  const [invoices, setInvoices] = useState<PatientInvoiceListItem[] | 'error' | null>(null);
  const [notifications, setNotifications] = useState<PortalNotification[] | 'error' | null>(null);
  const [notifBusy, setNotifBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const loadMine = useCallback(async () => {
    const res = await patientApiFetch<{ data: Appointment[] }>('/me/appointments');
    setAppointments(res.data);
  }, []);

  // Per-section load (Task 15): each section keeps its own loading/error state;
  // a 401 on any of them logs out (token expiry) like the profile load.
  const loadPortal = useCallback(() => {
    const guard = (err: unknown) => {
      if (err instanceof ApiError && err.status === 401) {
        clearPatientToken();
        router.replace('/patient/login');
      }
    };
    patientTimeline().then(setTimeline).catch((e: unknown) => {
      guard(e);
      setTimeline('error');
    });
    patientInvoices().then(setInvoices).catch((e: unknown) => {
      guard(e);
      setInvoices('error');
    });
    patientNotifications().then(setNotifications).catch((e: unknown) => {
      guard(e);
      setNotifications('error');
    });
  }, [router]);

  useEffect(() => {
    if (!getPatientToken()) {
      router.replace('/patient/login');
      return;
    }
    (async () => {
      try {
        const profile = await patientApiFetch<{ data: PatientProfile }>('/me/patient');
        setMe(profile.data);
        const br = await patientApiFetch<{ data: Branch[] }>('/branches');
        setBranches(br.data);
        await loadMine();
        loadPortal();
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          clearPatientToken();
          router.replace('/patient/login');
        }
      }
    })();
  }, [router, loadMine, loadPortal]);

  async function onBranch(b: string) {
    setBranchId(b);
    setDoctorId('');
    setSlots([]);
    const res = await patientApiFetch<{ data: Doctor[] }>(`/doctors?branch=${encodeURIComponent(b)}`);
    setDoctors(res.data);
  }

  async function onDoctor(d: string) {
    setDoctorId(d);
    setSlots([]);
  }

  async function onDate(d: string) {
    setDate(d);
    if (!d || !doctorId || !branchId) return;
    try {
      const res = await patientApiFetch<{ data: { slots: Slot[] } }>(
        `/doctors/${doctorId}/availability?date=${d}&branch=${encodeURIComponent(branchId)}`
      );
      setSlots(res.data.slots);
    } catch (err) {
      setSlots([]);
      setMessage(err instanceof Error ? err.message : 'Unavailable');
    }
  }

  async function book(slot: Slot) {
    setBusy(true);
    setMessage(null);
    try {
      await patientApiFetch('/appointments', {
        method: 'POST',
        body: JSON.stringify({ doctorUserId: doctorId, branchId, slotStart: slot.start }),
      });
      setMessage('✓');
      setSlots((s) => s.map((x) => (x.start === slot.start ? { ...x, available: false } : x)));
      await loadMine();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Booking failed');
    } finally {
      setBusy(false);
    }
  }

  async function cancel(id: string) {
    try {
      await patientApiFetch(`/appointments/${id}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ status: 'CANCELLED' }),
      });
      await loadMine();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'cancellation_too_late') {
        setMessage('24h'); // inside 24h: front desk decides (PRD F3)
      }
    }
  }

  /** Click an unread notification -> POST read -> re-render with readAt stamped. */
  async function onRead(n: PortalNotification) {
    if (n.readAt !== null || notifBusy) return;
    setNotifBusy(true);
    try {
      const updated = await markNotificationRead(n.id);
      setNotifications((list) =>
        list === null || list === 'error' ? list : list.map((x) => (x.id === updated.id ? updated : x))
      );
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'errorOccurred');
    } finally {
      setNotifBusy(false);
    }
  }

  if (!me) return <p>Loading…</p>;

  const today = new Date().toISOString().slice(0, 10);
  const maxDate = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
  const visible = appointments.filter((a) => a.status !== 'CANCELLED' || a.slotStart > new Date().toISOString());
  // Flatten entered results across visits, newest first (visits arrive startedAt desc;
  // the API does not order lab rows within a visit).
  const labRows =
    timeline && timeline !== 'error'
      ? timeline.visits
          .flatMap((v) => v.labResults)
          .slice()
          .sort((a, b) => b.enteredAt.localeCompare(a.enteredAt))
      : [];

  return (
    <main className="page">
      <section className="card">
        <h2 className="card-title">{t('profile')}</h2>
        <p>
          {me.fullNameAr} · {me.mobile}
        </p>
        <p className="small muted">
          {t('bloodType')}: {me.bloodType ?? t('none')} · {t('allergies')}:{' '}
          {me.allergies ?? t('none')}
        </p>
      </section>

      <section className="card">
        <h2 className="card-title">{t('bookAppointment')}</h2>
        <div style={{ display: 'grid', gap: 'var(--space-3)', maxWidth: 360 }}>
          <div>
            <label className="label" htmlFor="book-branch">
              {t('branch')}
            </label>
            <select
              id="book-branch"
              className="input"
              value={branchId}
              onChange={(e) => void onBranch(e.target.value)}
              required
            >
              <option value="" disabled>
                {t('branch')}
              </option>
              {branches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </div>
          {branchId && (
            <div>
              <label className="label" htmlFor="book-doctor">
                {t('doctor')}
              </label>
              <select
                id="book-doctor"
                className="input"
                value={doctorId}
                onChange={(e) => void onDoctor(e.target.value)}
                required
              >
                <option value="" disabled>
                  {t('doctor')}
                </option>
                {doctors.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.fullName}
                    {d.specialty ? ` — ${d.specialty}` : ''}
                  </option>
                ))}
              </select>
            </div>
          )}
          {doctorId && (
            <div>
              <label className="label" htmlFor="book-date">
                {t('date')}
              </label>
              <input
                id="book-date"
                className="input"
                type="date"
                min={today}
                max={maxDate}
                value={date}
                onChange={(e) => void onDate(e.target.value)}
                required
              />
            </div>
          )}
          {date && doctorId && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--space-2)' }}>
              {slots.length === 0 && <span className="muted">{t('noSlots')}</span>}
              {slots.map((s) => (
                <button
                  key={s.start}
                  className="btn"
                  disabled={!s.available || busy}
                  onClick={() => void book(s)}
                  title={new Date(s.start).toLocaleString()}
                >
                  {new Date(s.start).getUTCHours() + 3}:{String(new Date(s.start).getUTCMinutes()).padStart(2, '0')}
                  {!s.available && ' · ' + t('booked')}
                </button>
              ))}
            </div>
          )}
        </div>
      </section>

      <section className="card">
        <h2 className="card-title">{t('myAppointments')}</h2>
        {visible.length === 0 ? (
          <p className="muted">{t('none')}</p>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>{t('date')}</th>
                <th>{t('status')}</th>
                <th>{t('actions')}</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((a) => (
                <tr key={a.id}>
                  <td>
                    {ARABIC_DAYS[new Date(a.slotStart).getDay()]} {new Date(a.slotStart).toLocaleString()}
                  </td>
                  <td>{a.status}</td>
                  <td>
                    {a.status === 'SCHEDULED' && (
                      <button className="btn btn-danger" onClick={() => void cancel(a.id)}>
                        {t('cancel')}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="card">
        <h2 className="card-title">{t('labResults')}</h2>
        {timeline === null ? (
          <p className="muted">{t('loading')}</p>
        ) : timeline === 'error' ? (
          <p className="muted">{t('errorOccurred')}</p>
        ) : labRows.length === 0 ? (
          <p className="muted">{t('noResults')}</p>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>{t('name')}</th>
                <th>{t('result')}</th>
                <th>{t('date')}</th>
              </tr>
            </thead>
            <tbody>
              {labRows.map((r, i) => (
                <tr key={`${r.enteredAt}-${i}`}>
                  <td>{r.nameAr}</td>
                  <td>
                    {r.valueText}
                    {r.unit ? ` ${r.unit}` : ''}
                  </td>
                  <td>
                    {ARABIC_DAYS[new Date(r.enteredAt).getDay()]} {new Date(r.enteredAt).toLocaleString()}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="card">
        <h2 className="card-title">{t('invoices')}</h2>
        {invoices === null ? (
          <p className="muted">{t('loading')}</p>
        ) : invoices === 'error' ? (
          <p className="muted">{t('errorOccurred')}</p>
        ) : invoices.length === 0 ? (
          <p className="muted">{t('noInvoices')}</p>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>{t('date')}</th>
                <th>{t('status')}</th>
                <th>{t('total')}</th>
                <th>{t('paid')}</th>
                <th>{t('balance')}</th>
              </tr>
            </thead>
            <tbody>
              {invoices.map((inv) => (
                <tr key={inv.id}>
                  <td>
                    {ARABIC_DAYS[new Date(inv.createdAt).getDay()]} {new Date(inv.createdAt).toLocaleString()}
                  </td>
                  <td>
                    <span className={`badge ${INVOICE_BADGE[inv.status] ?? 'badge'}`}>
                      {INVOICE_STATUS_KEY[inv.status] ? t(INVOICE_STATUS_KEY[inv.status]) : inv.status}
                    </span>
                  </td>
                  <td>
                    {inv.total} {inv.currency}
                  </td>
                  <td>{inv.paid}</td>
                  <td>{inv.balance}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="card">
        <h2 className="card-title">{t('notifications')}</h2>
        {notifications === null ? (
          <p className="muted">{t('loading')}</p>
        ) : notifications === 'error' ? (
          <p className="muted">{t('errorOccurred')}</p>
        ) : notifications.length === 0 ? (
          <p className="muted">{t('noNotifications')}</p>
        ) : (
          <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 'var(--space-2)' }}>
            {notifications.map((n) => (
              <li key={n.id}>
                <button
                  className="btn"
                  style={{ width: '100%', textAlign: 'start' }}
                  disabled={n.readAt !== null || notifBusy}
                  onClick={() => void onRead(n)}
                  title={n.readAt === null ? t('markRead') : undefined}
                  aria-label={
                    n.readAt === null
                      ? `${t(NOTIF_LABELS[n.type] ?? 'notifDefault')} — ${t('markRead')}`
                      : t(NOTIF_LABELS[n.type] ?? 'notifDefault')
                  }
                >
                  <span style={{ fontWeight: n.readAt === null ? 700 : 400 }}>
                    {t(NOTIF_LABELS[n.type] ?? 'notifDefault')}
                    {n.readAt === null && ` — ${t('unread')}`}
                  </span>
                  <span className="small muted" style={{ display: 'block' }}>
                    {ARABIC_DAYS[new Date(n.createdAt).getDay()]} {new Date(n.createdAt).toLocaleString()}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {message && <p className="small">{message === '✓' ? '✓' : message}</p>}
      <button
        className="btn"
        onClick={() => {
          clearPatientToken();
          router.replace('/patient/login');
        }}
      >
        {t('signOut')}
      </button>
    </main>
  );
}
