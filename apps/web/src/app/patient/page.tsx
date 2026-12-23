'use client';

import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useI18n } from '@/lib/language-provider';
import {
  ApiError,
  clearPatientToken,
  getPatientToken,
  patientApiFetch,
  PatientProfile,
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
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const loadMine = useCallback(async () => {
    const res = await patientApiFetch<{ data: Appointment[] }>('/me/appointments');
    setAppointments(res.data);
  }, []);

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
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          clearPatientToken();
          router.replace('/patient/login');
        }
      }
    })();
  }, [router, loadMine]);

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

  if (!me) return <p>Loading…</p>;

  const today = new Date().toISOString().slice(0, 10);
  const maxDate = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
  const visible = appointments.filter((a) => a.status !== 'CANCELLED' || a.slotStart > new Date().toISOString());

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
